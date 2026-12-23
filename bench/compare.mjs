import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pairedCases } from './paired-cases.mjs';
import { benchmarkOptions } from './options.mjs';
import { buildLayout, inventory, layouts } from './layouts.mjs';
import { fabric, prepareFabric } from './fabric.mjs';
import { cells, escape, latencyStats } from './summary.mjs';

const rust = process.argv[2] === '--rust';
const { iterations, warmup, workloads, names } = benchmarkOptions(
  pairedCases, ['current', 'type-node', 'type-lemma'], process.argv.slice(rust ? 3 : 2),
);
const current = new URL('../data/', import.meta.url);
const baseline = await inventory(current);
const started = new Date().toISOString();
const out = fileURLToPath(new URL(`../bench-results/${rust ? 'rust' : 'cf'}-${started.replaceAll(':', '-')}/`, import.meta.url));
const report = {
  started, iterations, warmup, workloads, catalogs: { current: baseline }, fabric: {}, measurements: [],
  host: { cpu: cpus()[0].model, arch: arch(), platform: platform(), ramBytes: totalmem(), node: process.version },
};
const directories = new Map();
for (const corpus of new Set(workloads.map(w => w.request.corpus))) {
  console.log(`Verifying ${corpus} TF export and Context-Fabric mapped cache…`);
  const { dir, meta } = await prepareFabric(corpus, baseline.key);
  report.fabric[corpus] = meta;
  directories.set(corpus, dir);
}

const directWorker = fileURLToPath(new URL('./direct.mjs', import.meta.url));
const binary = fileURLToPath(new URL('../rust/target/release/tf-lake', import.meta.url));
const enginesFor = name => rust ? [`TypeScript / ${name}`, `Rust / ${name}`] : [name];
const mib = 1024 ** 2;
const fixed = n => n.toFixed(2);
const reference = new Map();
function record(work, engine, result) {
  if (engine === 'Context-Fabric') reference.set(work.id, result.digest);
  assert.equal(result.digest, reference.get(work.id), `${engine}/${work.id}: different node tuples; do not compare timings`);
  assert.equal(result.samples.length, iterations);
  const summary = {
    ...latencyStats(result.samples),
    cpuMs: result.samples.reduce((n, s) => n + s.userMs + s.systemMs, 0) / iterations,
    peakMiB: Math.max(...[result.first, ...result.samples].flatMap(s => [s.peakBytes, s.rssBytes])) / mib,
  };
  console.log(`${work.id.padEnd(15)} ${engine.padEnd(16)} ${work.expected} tuples · p50 ${fixed(summary.p50)} ms · ` +
    `p95 ${fixed(summary.p95)} ms · CPU ${fixed(summary.cpuMs)} ms · peak ${fixed(summary.peakMiB)} MiB`);
  report.measurements.push({ id: work.id, engine, ...result, summary });
}

for (const name of names) {
  const dir = name === 'current' ? null : await mkdtemp(join(tmpdir(), 'nuberea-cf-comparison-'));
  const root = dir ? pathToFileURL(`${dir}/`) : current;
  try {
    if (dir) {
      const built = await buildLayout(layouts[name], root, baseline.key, new Set(workloads.map(w => w.request.corpus)));
      const catalog = await inventory(root);
      assert.equal(catalog.key, built.key);
      report.catalogs[name] = { ...catalog, buildMs: built.buildMs };
    }
    for (const [i, work] of workloads.entries()) {
      const { request, template, expected } = work;
      if (name === 'current') {
        const result = fabric('run', directories.get(request.corpus), { template, expected, iterations, warmup });
        record(work, 'Context-Fabric', result);
      }
      const input = { request, expected, iterations, warmup, key: report.catalogs[name].key };
      const engines = enginesFor(name);
      if (i % 2) engines.reverse();
      for (const engine of engines) {
        const native = engine.startsWith('Rust /');
        const result = execFileSync(native ? binary : process.execPath,
          native ? ['--bench', fileURLToPath(root)] : [directWorker, root.href],
          { input: JSON.stringify(input), encoding: 'utf8', timeout: 300_000 });
        record(work, engine, JSON.parse(result));
      }
    }
  } finally {
    if (dir) await rm(dir, { recursive: true });
  }
}
report.finished = new Date().toISOString();
await mkdir(out, { recursive: true });
await writeFile(join(out, 'metrics.json'), JSON.stringify(report, null, 2));
await writeFile(join(out, 'report.html'), render());
console.log(`Verified all binding tuples. Output: ${out}`);

function render() {
  const engines = ['Context-Fabric', ...names.flatMap(enginesFor)];
  const table = engines.map(engine => {
    const runs = report.measurements.filter(x => x.engine === engine);
    return cells([engine, fixed(runs.reduce((n, r) => n + r.summary.meanMs, 0)),
      fixed(runs.reduce((n, r) => n + r.summary.cpuMs, 0)),
      fixed(Math.max(...runs.map(r => r.summary.peakMiB)))]);
  }).join('');
  const rows = workloads.flatMap(w => {
    const runs = engines.map(engine => report.measurements.find(x => x.id === w.id && x.engine === engine));
    return runs.map(r => cells([w.id, r.engine, w.expected, fixed(r.openMs), fixed(r.first.wallMs),
      fixed(r.summary.p50), fixed(r.summary.p95), fixed(r.summary.cpuMs),
      fixed(r.openRssBytes / mib), fixed(r.summary.peakMiB), fixed(r.summary.p50 / runs[0].summary.p50)]));
  }).join('');
  const corpora = Object.entries(report.fabric).map(([name, m]) => cells([name, m.nodes, m.slots, m.features,
    m.edges, fixed(baseline.tables[name].bytes / mib), fixed(m.tfBytes / mib), fixed(m.mappedBytes / mib),
    fixed(m.exportMs / 1000), fixed(m.compileMs / 1000)])).join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>NuBerea vs Context-Fabric</title>
<style>body{font:15px/1.5 system-ui;color:#153948;margin:3%}table{border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{padding:.45em .8em;border-bottom:1px solid #ccd;text-align:right;white-space:nowrap}thead{position:sticky;top:0;background:#164756;color:white}
td:first-child,th:first-child{text-align:left}tr:hover{background:#e3f2ed}p{max-width:82em}</style>
<h1>NuBerea ${rust ? 'TypeScript and Rust' : 'TypeScript'} DuckLake vs Context-Fabric</h1>
<p>${escape(started)} · ${escape(report.host.cpu)} · Node ${escape(process.version)} · DuckDB ${escape(baseline.duckdb)}
(${baseline.threads} threads) · Context-Fabric 0.6.0 (Rust core, Python ${escape(Object.values(report.fabric)[0].python)})</p>
<p><b>All ${workloads.length} workloads matched exactly.</b> Sorted tuples use the same native node IDs,
variable order and multiplicities. ${iterations} timed repetitions after first query and ${warmup} warmups.
No MCP transport, evidence, text rendering, pagination, or result truncation.</p>
${rust ? `<p>The native release build and TypeScript dynamically link the same DuckDB library. Both compile
the pattern and materialize all IDs. Pair order alternates by workload. This compares implementations
(including drivers and allocation), not just languages. Context-Fabric uses a different storage engine.</p>` : ''}
<h2>One query per workload</h2>
<table><thead><tr><th>Engine / layout</th><th>Sum of mean ms</th><th>Sum of CPU ms</th><th>Max RSS MiB</th></tr></thead><tbody>${table}</tbody></table>
<h2>Direct materialization of every matching tuple</h2>
<table><thead><tr><th>Query</th><th>Engine / layout</th><th>Tuples</th><th>Open ms</th><th>First ms</th>
<th>p50 ms</th><th>p95 ms</th><th>CPU ms</th><th>Open MiB</th><th>Peak MiB</th><th>p50 / CF</th></tr></thead>
<tbody>${rows}</tbody></table>
<p>One fresh process and one connection or mapped corpus per row. Open excludes interpreter startup;
first call is not a cold-disk measurement. p50 / CF above 1 means slower than Context-Fabric.
Times include parsing, planning, execution and conversion to host tuples, not sorting and hashing.
CPU includes all worker threads. Peak is process RSS high-water through the measured calls, including
runtime, mapped pages and prior parity checks, not private heap. No process peaks are added together.</p>
<h2>Same Macula graphs</h2>
<table><thead><tr><th>Corpus</th><th>Nodes</th><th>Slots</th><th>Features</th><th>Edge types</th>
<th>Active Parquet MiB</th><th>TF MiB</th><th>Mapped MiB</th><th>TF export s</th><th>CF compile s</th></tr></thead>
<tbody>${corpora}</tbody></table>
<p>The source is the pinned DuckLake snapshot converted to TF, not a separate upstream edition.
Export time starts from the staged Parquet copy. Build times are from the original preparation, even
when caches were reused. Context-Fabric maps a compiled CFR file; page faults are not equivalent to
DuckLake Parquet READ bytes. No disk-throughput ratio is inferred. <a href="metrics.json">Templates, patterns, versions and raw samples</a>.</p></html>`;
}
