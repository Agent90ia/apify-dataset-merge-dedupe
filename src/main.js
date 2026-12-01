import { Actor, log } from 'apify';
import { stringify } from 'csv-stringify/sync';
import ExcelJS from 'exceljs';
import dns from 'node:dns/promises';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    flatten, parseTextToItems, dedupeKey, hash12, passesFilters, validateFilters, pickRename,
    completeness, compareBy, collectColumns, cell,
} from './lib.js';

const EVENT_NAME = 'item-output';
const STATE_STORE = 'dataset-merge-dedupe-state';
const MAX_REDIRECTS = 5;
const XLSX_MAX_ROWS = 1_000_000;

function isPrivateIp(ip) {
    if (net.isIPv4(ip)) {
        const [a, b] = ip.split('.').map(Number);
        return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
    }
    const l = ip.toLowerCase();
    if (l.startsWith('::ffff:')) return isPrivateIp(l.slice(7));
    return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80');
}

/** Only fetch public http(s) hosts: the Actor must not become a way to probe internal networks. */
async function assertPublicUrl(rawUrl) {
    const u = new URL(rawUrl);
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`Unsupported protocol ${u.protocol}`);
    if (process.env.DMD_ALLOW_PRIVATE === '1') return u;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('Host resolves to a non-public address');
    return u;
}

async function download(rawUrl, maxBytes, headers) {
    let current = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        await assertPublicUrl(current);
        const res = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(120_000), headers: { 'user-agent': 'Mozilla/5.0 (compatible; ApifyDatasetMerge/0.1)', ...headers } });
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { current = new URL(res.headers.get('location'), current).toString(); continue; }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (Number(res.headers.get('content-length') || 0) > maxBytes) throw new Error(`File larger than ${maxBytes} bytes`);
        const chunks = []; let total = 0;
        for await (const c of res.body) { total += c.length; if (total > maxBytes) throw new Error(`File larger than ${maxBytes} bytes`); chunks.push(c); }
        return { text: Buffer.concat(chunks, total).toString('utf8'), contentType: res.headers.get('content-type') || '' };
    }
    throw new Error('Too many redirects');
}

await Actor.init();
const startedAt = Date.now();
const input = (await Actor.getInput()) ?? {};
const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const o = {
    datasetIds: list(input.datasetIds).map((x) => String(x).trim()).filter(Boolean),
    sourceUrls: list(input.sourceUrls).map((x) => (typeof x === 'string' ? x : x?.url)).filter(Boolean),
    jsonPath: input.jsonPath || undefined,
    csvDelimiter: input.csvDelimiter || undefined,
    inferTypes: input.csvInferTypes ?? true,
    maxBytes: Math.round((Number(input.maxFileSizeMB) || 100) * 1024 * 1024),
    maxItemsPerSource: Number(input.maxItemsPerSource) || 0,
    addSourceField: input.addSourceField ?? false,
    flatten: input.flattenNested ?? false,
    trimStrings: input.trimStrings ?? false,
    filters: list(input.filters),
    filterMode: input.filterMode ?? 'all',
    dedupeFields: list(input.dedupeFields).map(String).filter(Boolean),
    dedupe: { trim: input.dedupeTrim ?? true, ignoreCase: input.dedupeIgnoreCase ?? true, skipEmptyKeys: input.keepItemsWithEmptyKey ?? true },
    keep: input.keepStrategy ?? 'first',
    onlyNew: input.onlyNewItems ?? false,
    stateKey: String(input.stateKey || 'default').replace(/[^a-zA-Z0-9!\-_.'()]/g, '_').slice(0, 100),
    updateState: input.updateState ?? true,
    include: list(input.includeFields).map(String),
    exclude: list(input.excludeFields).map(String),
    rename: input.renameFields && typeof input.renameFields === 'object' ? input.renameFields : {},
    sortBy: input.sortBy || '',
    sortOrder: input.sortOrder ?? 'asc',
    maxItems: Number(input.maxItems) || 0,
    exports: list(input.exportFormats ?? []).map(String),
};
if (!o.datasetIds.length && !o.sourceUrls.length) await Actor.fail('No input sources. Provide "datasetIds" and/or "sourceUrls".');
try { validateFilters(o.filters); } catch (e) { await Actor.fail(e.message); }
if (o.dedupeFields.length === 0 && o.keep !== 'first') log.info('No dedupeFields: whole items are compared.');

const stats = { sources: [], read: 0, filteredOut: 0, duplicatesRemoved: 0, alreadySeen: 0, emptyKeyKept: 0, output: 0, charged: 0, failedSources: 0 };

async function* readSource(src) {
    if (src.kind === 'dataset') {
        const ds = await Actor.openDataset(src.ref);
        let offset = 0;
        for (;;) {
            const page = await ds.getData({ offset, limit: 1000, clean: false });
            if (!page.items.length) break;
            for (const it of page.items) yield it;
            offset += page.items.length;
            if (offset >= page.total) break;
        }
    } else {
        const { text, contentType } = await download(src.ref, o.maxBytes, { accept: 'application/json,text/csv,text/plain,*/*;q=0.5' });
        for (const it of parseTextToItems(text, { contentType, url: src.ref, jsonPath: o.jsonPath, delimiter: o.csvDelimiter, inferTypes: o.inferTypes })) yield it;
    }
}

const sources = [
    ...o.datasetIds.map((ref) => ({ kind: 'dataset', ref })),
    ...o.sourceUrls.map((ref) => ({ kind: 'url', ref })),
];
const kept = new Map(); // dedupe key -> { item, source }
let anon = 0;
for (const [si, src] of sources.entries()) {
    const label = src.kind === 'dataset' ? `dataset:${src.ref}` : src.ref;
    const s = { source: label, read: 0, filteredOut: 0, duplicates: 0, error: null };
    stats.sources.push(s);
    try {
        for await (const raw of readSource(src)) {
            if (o.maxItemsPerSource && s.read >= o.maxItemsPerSource) break;
            s.read++;
            let item = o.flatten ? flatten(raw) : { ...raw };
            if (o.trimStrings) for (const k of Object.keys(item)) if (typeof item[k] === 'string') item[k] = item[k].trim();
            if (o.addSourceField) item = { ...item, _source: label, _sourceIndex: si };
            if (!passesFilters(item, o.filters, o.filterMode)) { s.filteredOut++; continue; }
            const key = dedupeKey(item, o.dedupeFields, o.dedupe);
            if (key === null) { kept.set(`\u0000empty-${anon++}`, { item, empty: true }); stats.emptyKeyKept++; continue; }
            const prev = kept.get(key);
            if (!prev) { kept.set(key, { item }); continue; }
            s.duplicates++;
            if (o.keep === 'last' || (o.keep === 'mostComplete' && completeness(item) > completeness(prev.item))) prev.item = item;
        }
    } catch (err) {
        s.error = String(err?.message ?? err).slice(0, 300);
        stats.failedSources++;
        log.warning(`Source ${label} failed: ${s.error}`);
    }
    stats.read += s.read; stats.filteredOut += s.filteredOut; stats.duplicatesRemoved += s.duplicates;
    log.info(`Source ${si + 1}/${sources.length} ${label}: read ${s.read}, filtered out ${s.filteredOut}, duplicates ${s.duplicates}${s.error ? `, ERROR ${s.error}` : ''}`);
}
if (stats.failedSources === sources.length) await Actor.fail('All sources failed. See log.');

// "only new items" mode: state = set of 96-bit key hashes in a named key-value store.
let stateStore = null; let seen = new Set();
if (o.onlyNew) {
    stateStore = await Actor.openKeyValueStore(STATE_STORE);
    const buf = await stateStore.getValue(`STATE-${o.stateKey}`);
    if (buf) { const b = Buffer.from(buf); for (let i = 0; i + 12 <= b.length; i += 12) seen.add(b.subarray(i, i + 12).toString('hex')); }
    log.info(`Only-new mode: state "${o.stateKey}" holds ${seen.size} known item(s).`);
}
let rows = [];
for (const [key, { item, empty }] of kept) {
    let h = null;
    if (o.onlyNew && !empty) {
        h = hash12(key);
        if (seen.has(h)) { stats.alreadySeen++; continue; }
    }
    rows.push({ item, h });
}
if (o.sortBy) { const cmp = compareBy(o.sortBy, o.sortOrder); rows.sort((a, b) => cmp(a.item, b.item)); }
if (o.maxItems && rows.length > o.maxItems) { log.warning(`Limiting output to ${o.maxItems} items (maxItems).`); rows = rows.slice(0, o.maxItems); }
const transform = { include: o.include, exclude: o.exclude, rename: o.rename };
const hasTransform = o.include.length || o.exclude.length || Object.keys(o.rename).length;

const outputItems = []; const pushedHashes = [];
let limitReached = false;
for (let i = 0; i < rows.length && !limitReached; i += 500) {
    const slice = rows.slice(i, i + 500);
    const data = slice.map((r) => (hasTransform ? pickRename(r.item, transform) : r.item));
    const res = await Actor.pushData(data, EVENT_NAME);
    outputItems.push(...data);
    for (const r of slice) if (r.h) pushedHashes.push(r.h);
    stats.charged += data.length;
    if (res?.eventChargeLimitReached) { limitReached = true; log.warning('Maximum charged cost reached: stopping output.'); }
}
stats.output = outputItems.length;

const links = {};
if (outputItems.length) {
    const store = await Actor.openKeyValueStore();
    const columns = collectColumns(outputItems);
    if (o.exports.includes('csv')) {
        const csv = stringify([columns, ...outputItems.map((it) => columns.map((c) => cell(it[c])))]);
        await store.setValue('OUTPUT.csv', csv, { contentType: 'text/csv; charset=utf-8' });
        links.csv = store.getPublicUrl('OUTPUT.csv');
    }
    if (o.exports.includes('xlsx')) {
        const tmp = path.join(os.tmpdir(), `dmd-${process.pid}.xlsx`);
        const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: tmp, useStyles: false });
        const ws = wb.addWorksheet('Merged');
        ws.addRow(columns).commit();
        const cap = Math.min(outputItems.length, XLSX_MAX_ROWS);
        if (outputItems.length > cap) log.warning(`XLSX limited to ${cap} rows; use CSV or the dataset for the rest.`);
        for (let i = 0; i < cap; i++) ws.addRow(columns.map((c) => { const v = cell(outputItems[i][c]); return typeof v === 'string' ? v.slice(0, 32000) : v; })).commit();
        await ws.commit(); await wb.commit();
        await store.setValue('OUTPUT.xlsx', fs.readFileSync(tmp), { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        fs.rmSync(tmp, { force: true });
        links.xlsx = store.getPublicUrl('OUTPUT.xlsx');
    }
}

if (o.onlyNew && o.updateState) {
    const add = Buffer.concat(pushedHashes.map((h) => Buffer.from(h, 'hex')));
    const old = await stateStore.getValue(`STATE-${o.stateKey}`);
    await stateStore.setValue(`STATE-${o.stateKey}`, Buffer.concat([old ? Buffer.from(old) : Buffer.alloc(0), add]), { contentType: 'application/octet-stream' });
    log.info(`State "${o.stateKey}" updated: +${pushedHashes.length} (total ${seen.size + pushedHashes.length}).`);
}

const summary = { ...stats, ...links, durationSecs: Number(((Date.now() - startedAt) / 1000).toFixed(1)) };
await Actor.setValue('OUTPUT', summary);
log.info('Summary', { read: stats.read, filteredOut: stats.filteredOut, duplicatesRemoved: stats.duplicatesRemoved, alreadySeen: stats.alreadySeen, output: stats.output });
await Actor.exit();
