// Local test harness: 3 cases on REAL public datasets, verified against an independent Python reference.
// Apify SDK local storage emulation, no Apify account needed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';

const root = path.resolve(import.meta.dirname, '..');
const fx = path.join(root, 'test/fixtures');
fs.mkdirSync(fx, { recursive: true });
const FILES = {
    'sp500.csv': 'https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv',
    'nasdaq.csv': 'https://raw.githubusercontent.com/datasets/nasdaq-listings/main/data/nasdaq-listed.csv',
    'comments.json': 'https://jsonplaceholder.typicode.com/comments',
    'airports.csv': 'https://raw.githubusercontent.com/datasets/airport-codes/main/data/airport-codes.csv',
};
for (const [f, u] of Object.entries(FILES)) {
    if (!fs.existsSync(path.join(fx, f))) fs.writeFileSync(path.join(fx, f), Buffer.from(await (await fetch(u)).arrayBuffer()));
}
const expected = (c) => JSON.parse(spawnSync('python3', ['-I', path.join(root, 'test/expected.py'), c, fx], { encoding: 'utf8' }).stdout);
let failures = 0;
const check = (cond, msg) => { if (!cond) { failures++; console.log('  CHECK FAILED:', msg); } else console.log('  ok:', msg); };

function runActor(dir, input, label, measure = false) {
    fs.mkdirSync(path.join(dir, 'key_value_stores/default'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'key_value_stores/default/INPUT.json'), JSON.stringify(input));
    fs.rmSync(path.join(dir, 'datasets/default'), { recursive: true, force: true });
    fs.rmSync(path.join(dir, 'key_value_stores/default/OUTPUT.json'), { force: true });
    const cmd = measure ? '/usr/bin/time' : 'node';
    const args = measure ? ['-v', 'node', 'src/main.js'] : ['src/main.js'];
    const t0 = Date.now();
    const r = spawnSync(cmd, args, { cwd: root, env: { ...process.env, CRAWLEE_STORAGE_DIR: dir, APIFY_LOG_LEVEL: 'INFO' }, encoding: 'utf8', maxBuffer: 1 << 28 });
    const secs = (Date.now() - t0) / 1000;
    console.log(`\n--- ${label} (wall ${secs.toFixed(1)}s, exit ${r.status}) ---`);
    console.log((r.stdout + r.stderr).split('\n').filter((l) => /INFO|WARN|ERROR/.test(l)).join('\n'));
    let time = null;
    if (measure) {
        const g = (re) => (r.stderr.match(re) || [])[1];
        time = { user: Number(g(/User time \(seconds\): ([\d.]+)/)), sys: Number(g(/System time \(seconds\): ([\d.]+)/)), rssMB: Number(g(/Maximum resident set size \(kbytes\): (\d+)/)) / 1024 };
        console.log('TIME', JSON.stringify(time));
    }
    const out = JSON.parse(fs.readFileSync(path.join(dir, 'key_value_stores/default/OUTPUT.json'), 'utf8'));
    const dsDir = path.join(dir, 'datasets/default');
    const items = fs.existsSync(dsDir) ? fs.readdirSync(dsDir).sort().map((f) => JSON.parse(fs.readFileSync(path.join(dsDir, f), 'utf8'))) : [];
    check(r.status === 0, `${label}: exit 0`);
    return { out, items, time, secs };
}
const fresh = (n) => { const d = path.join(root, 'storage-test', n); fs.rmSync(d, { recursive: true, force: true }); return d; };

// ---------- T1: merge 2 real CSV files by URL, dedupe by Symbol, export CSV + XLSX
{
    const e = expected('t1');
    const dir = fresh('t1');
    const { out, items } = runActor(dir, {
        sourceUrls: [{ url: FILES['sp500.csv'] }, { url: FILES['nasdaq.csv'] }], dedupeFields: ['Symbol'], keepStrategy: 'first',
        addSourceField: true, exportFormats: ['csv', 'xlsx'],
    }, 'T1 merge S&P500 + NASDAQ CSV by Symbol');
    console.log('expected', JSON.stringify(e), 'got', JSON.stringify({ read: out.read, dup: out.duplicatesRemoved, output: out.output }));
    check(out.read === e.read, `rows read ${out.read} == ${e.read}`);
    check(out.output === e.unique, `unique symbols ${out.output} == ${e.unique}`);
    check(out.duplicatesRemoved === e.read - e.unique, `duplicates removed ${out.duplicatesRemoved} == ${e.read - e.unique}`);
    check(items.length === e.unique && new Set(items.map((i) => String(i.Symbol).toLowerCase())).size === items.length, 'dataset has no duplicate Symbol');
    const aapl = items.find((i) => i.Symbol === 'MMM');
    check(aapl && aapl._source.includes('constituents') && aapl.Security === '3M', 'first-seen wins: MMM kept from S&P file with full columns');
    const csvLines = fs.readFileSync(path.join(dir, 'key_value_stores/default/OUTPUT.csv'), 'utf8').trim().split('\n').length;
    check(csvLines > e.unique, `CSV written (${csvLines} lines incl. multi-line cells)`);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(path.join(dir, 'key_value_stores/default/OUTPUT.xlsx'));
    check(wb.worksheets[0].rowCount === e.unique + 1, `XLSX rows ${wb.worksheets[0].rowCount} == ${e.unique + 1}`);
}

// ---------- T2: Apify datasets, only-new mode across 3 runs, filter + select + rename
{
    const e = expected('t2');
    const dir = fresh('t2');
    const comments = JSON.parse(fs.readFileSync(path.join(fx, 'comments.json'), 'utf8'));
    const mk = (name, arr) => { const d = path.join(dir, 'datasets', name); fs.mkdirSync(d, { recursive: true }); arr.forEach((x, i) => fs.writeFileSync(path.join(d, `${String(i + 1).padStart(9, '0')}.json`), JSON.stringify(x))); };
    mk('scrape-monday', comments.slice(0, 300)); mk('scrape-tuesday', comments);
    const base = { onlyNewItems: true, stateKey: 'comments', dedupeFields: ['id'] };
    let r = runActor(dir, { ...base, datasetIds: ['scrape-monday'] }, 'T2 run 1 (first 300 comments)');
    check(r.out.output === e.run1, `run1 output ${r.out.output} == ${e.run1}`);
    r = runActor(dir, { ...base, datasetIds: ['scrape-tuesday'], filters: [{ field: 'postId', op: 'gte', value: 80 }], includeFields: ['id', 'postId', 'email'], renameFields: { email: 'contact' } }, 'T2 run 2 (500 comments, 300 already seen, filter postId>=80, select+rename)');
    check(r.out.output === e.run2, `run2 output ${r.out.output} == ${e.run2}`);
    check(r.items.every((i) => i.id > 300 && Object.keys(i).join() === 'id,postId,contact'), 'run2 items are new, columns = id,postId,contact');
    r = runActor(dir, { ...base, datasetIds: ['scrape-tuesday'] }, 'T2 run 3 (same 500, no filter)');
    check(r.out.output === e.run3, `run3 output ${r.out.output} == ${e.run3} (items filtered out in run 2 are still new)`);
    r = runActor(dir, { ...base, datasetIds: ['scrape-tuesday'] }, 'T2 run 4 (nothing new)');
    check(r.out.output === 0 && r.out.alreadySeen === e.total, `run4 output ${r.out.output} == 0, alreadySeen ${r.out.alreadySeen} == ${e.total}`);
}

// ---------- T3: large merge (URL 86k rows + dataset of 20k rows), filter, mostComplete dedupe; CPU/RAM measurement
{
    const e = expected('t3');
    const dir = fresh('t3');
    const airports = fs.readFileSync(path.join(fx, 'airports.csv'), 'utf8');
    const { parse } = await import('csv-parse/sync');
    const rows = parse(airports, { columns: true }).slice(0, 20000);
    const d = path.join(dir, 'datasets/first20k'); fs.mkdirSync(d, { recursive: true });
    // dataset items stored as ONE file per 1000 items would break the emulator; write one file per item
    rows.forEach((x, i) => fs.writeFileSync(path.join(d, `${String(i + 1).padStart(9, '0')}.json`), JSON.stringify(x)));
    const { out, items, time, secs } = runActor(dir, {
        datasetIds: ['first20k'], sourceUrls: [{ url: FILES['airports.csv' ] }].map((x) => x), csvInferTypes: false,
        dedupeFields: ['ident'], keepStrategy: 'mostComplete',
        filters: [{ field: 'iso_country', op: 'in', value: 'US,CA,GB' }, { field: 'type', op: 'neq', value: 'closed' }],
        includeFields: ['ident', 'type', 'name', 'iso_country', 'municipality'], exportFormats: ['csv'],
    }, 'T3 airports: 20k-item dataset + 86k-row CSV, filter, dedupe', true);
    console.log('expected', JSON.stringify(e), 'got', JSON.stringify({ read: out.read, filtered: out.filteredOut, output: out.output }));
    check(out.read === e.read, `rows read ${out.read} == ${e.read}`);
    check(out.filteredOut === e.filtered_out, `filtered out ${out.filteredOut} == ${e.filtered_out}`);
    check(out.output === e.unique, `unique idents ${out.output} == ${e.unique}`);
    const cpu = time.user + time.sys;
    const per10kRead = cpu / (out.read / 10000), per10kOut = cpu / (out.output / 10000);
    console.log(`COST: CPU ${cpu.toFixed(1)}s, RSS ${time.rssMB.toFixed(0)} MB, wall ${secs.toFixed(1)}s, ${out.read} read -> ${out.output} out; CPU-s per 10,000 items read = ${per10kRead.toFixed(2)}`);
}
console.log(failures ? `\nFAILURES: ${failures}` : '\nALL TESTS PASSED');
process.exit(failures ? 1 : 0);
