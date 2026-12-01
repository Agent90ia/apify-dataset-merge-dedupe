// Pure helpers (no Apify SDK): parsing, flattening, filtering, dedupe keys. Unit-testable.
import { parse as parseCsv } from 'csv-parse/sync';
import crypto from 'node:crypto';

export function getPath(obj, p) {
    if (obj == null) return undefined;
    if (Object.prototype.hasOwnProperty.call(obj, p)) return obj[p];
    let cur = obj;
    for (const part of p.split('.')) {
        if (cur == null || typeof cur !== 'object') return undefined;
        cur = cur[part];
    }
    return cur;
}

/** Nested objects -> dot-notation keys. Arrays are kept as-is (stringified only on CSV/XLSX export). */
export function flatten(obj, prefix = '', out = {}) {
    for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) flatten(v, key, out);
        else out[key] = v;
    }
    return out;
}

export function isEmpty(v) {
    return v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && !v.length);
}

function inferType(s) {
    if (typeof s !== 'string') return s;
    if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(s) && String(Number(s)) === s && Number.isSafeInteger(Math.trunc(Number(s)))) return Number(s);
    if (s === 'true') return true;
    if (s === 'false') return false;
    return s;
}

export function parseCsvText(text, { delimiter, inferTypes = true } = {}) {
    const rows = parseCsv(text.replace(/^﻿/, ''), {
        columns: true, skip_empty_lines: true, relax_column_count: true, relax_quotes: true, bom: true,
        delimiter: delimiter || [',', ';', '\t', '|'],
    });
    return inferTypes ? rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === '' ? null : inferType(v)]))) : rows;
}

/** Auto-detect JSON array / JSON object wrapping an array / JSON Lines / CSV. */
export function parseTextToItems(text, { contentType = '', url = '', jsonPath, delimiter, inferTypes = true } = {}) {
    const t = text.trimStart();
    const looksJson = t.startsWith('[') || t.startsWith('{');
    if (looksJson && !/csv/i.test(contentType) && !/\.csv(\?|$)/i.test(url)) {
        try {
            let data = JSON.parse(t);
            if (jsonPath) data = getPath(data, jsonPath);
            else if (!Array.isArray(data)) {
                const arr = Object.values(data).find((v) => Array.isArray(v) && v.length && typeof v[0] === 'object');
                data = arr ?? [data];
            }
            if (!Array.isArray(data)) throw new Error(`jsonPath "${jsonPath}" does not point to an array`);
            return data.map((x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : { value: x }));
        } catch (e) {
            if (e.message.includes('jsonPath')) throw e;
            const lines = t.split(/\r?\n/).filter((l) => l.trim());
            try { return lines.map((l) => JSON.parse(l)); } catch { throw new Error(`Cannot parse JSON: ${e.message}`); }
        }
    }
    return parseCsvText(text, { delimiter, inferTypes });
}

function norm(v, o) {
    if (typeof v === 'string') {
        let s = v;
        if (o.trim) s = s.trim().replace(/\s+/g, ' ');
        if (o.ignoreCase) s = s.toLowerCase();
        return s;
    }
    return v;
}

function stable(v) {
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
    return JSON.stringify(v ?? null);
}

/** Dedupe key; null when every key field is empty and skipEmptyKeys is set (item then always kept). */
export function dedupeKey(item, fields, o) {
    if (!fields.length) return stable(Object.fromEntries(Object.entries(item).map(([k, v]) => [k, norm(v, o)])));
    const vals = fields.map((f) => norm(getPath(item, f), o));
    if (o.skipEmptyKeys && vals.every(isEmpty)) return null;
    return stable(vals);
}

export const hash12 = (key) => crypto.createHash('sha1').update(key).digest('hex').slice(0, 24);

const OPS = {
    eq: (a, b) => a === b || String(a) === String(b),
    neq: (a, b) => !(a === b || String(a) === String(b)),
    contains: (a, b) => String(a ?? '').toLowerCase().includes(String(b).toLowerCase()),
    notContains: (a, b) => !String(a ?? '').toLowerCase().includes(String(b).toLowerCase()),
    startsWith: (a, b) => String(a ?? '').toLowerCase().startsWith(String(b).toLowerCase()),
    gt: (a, b) => Number(a) > Number(b),
    gte: (a, b) => Number(a) >= Number(b),
    lt: (a, b) => Number(a) < Number(b),
    lte: (a, b) => Number(a) <= Number(b),
    regex: (a, b) => new RegExp(b, 'i').test(String(a ?? '')),
    in: (a, b) => (Array.isArray(b) ? b : String(b).split(',')).map((x) => String(x).trim()).includes(String(a)),
    exists: (a) => !isEmpty(a),
    notExists: (a) => isEmpty(a),
};

export function validateFilters(filters) {
    for (const f of filters) {
        if (!f?.field || !OPS[f.op]) throw new Error(`Invalid filter ${JSON.stringify(f)}. Operators: ${Object.keys(OPS).join(', ')}`);
        if (f.op === 'regex') new RegExp(f.value, 'i');
    }
}

export function passesFilters(item, filters, mode = 'all') {
    if (!filters.length) return true;
    const test = (f) => OPS[f.op](getPath(item, f.field), f.value);
    return mode === 'any' ? filters.some(test) : filters.every(test);
}

export function pickRename(item, { include, exclude, rename }) {
    let out;
    if (include.length) { out = {}; for (const f of include) { const v = getPath(item, f); if (v !== undefined) out[f] = v; else out[f] = null; } }
    else out = { ...item };
    for (const f of exclude) delete out[f];
    for (const [from, to] of Object.entries(rename)) {
        if (from in out && from !== to) { const entries = Object.entries(out).map(([k, v]) => [k === from ? to : k, v]); out = Object.fromEntries(entries); }
    }
    return out;
}

export function completeness(item) { return Object.values(item).filter((v) => !isEmpty(v)).length; }

export function compareBy(field, order) {
    const dir = order === 'desc' ? -1 : 1;
    return (a, b) => {
        const x = getPath(a, field), y = getPath(b, field);
        if (isEmpty(x) && isEmpty(y)) return 0;
        if (isEmpty(x)) return 1;
        if (isEmpty(y)) return -1;
        if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir;
        return String(x).localeCompare(String(y), undefined, { numeric: true }) * dir;
    };
}

export function collectColumns(items) {
    const cols = new Set();
    for (const it of items) for (const k of Object.keys(it)) cols.add(k);
    return [...cols];
}

export const cell = (v) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : v);
