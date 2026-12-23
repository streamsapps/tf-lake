import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { benchmarkOptions } from './options.mjs';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { cases } from './cases.mjs';
import { layouts, buildLayout, inventory } from './layouts.mjs';
import { lookupProbe } from './reads.mjs';
import { reportHtml, summarize } from './summary.mjs';

const { iterations, warmup, selected, workloads, names } = benchmarkOptions(cases);
const current = new URL('../data/', import.meta.url);
const worker = fileURLToPath(new URL('./worker.mjs', import.meta.url));
const started = new Date().toISOString();
const output = fileURLToPath(new URL(`../bench-results/${started.replaceAll(':', '-')}/`, import.meta.url));
const results = {
  started, iterations, warmup, cases: selected, layouts: names,
  host: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0].model,
    logicalCpus: cpus().length, ramBytes: totalmem(), node: process.version },
  catalogs: {}, measurements: [], failures: [],
};
const signatures = new Map();

async function runCase(layout, root, key, workload) {
  const client = new Client({ name: 'nuberea-bench', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [worker, root.href] });
  async function call(request) {
    const response = await client.callTool(request);
    if (response.isError || !response.structuredContent) {
      throw new Error(`${request.name}: ${response.content[0]?.text ?? 'missing structured response'}`);
    }
    return response.structuredContent;
  }
  const meter = op => call({ name: 'bench_meter', arguments: { op } });
  async function round() {
    const start = performance.now();
    const calls = await Promise.all(workload.calls.map(async request => {
      const t = performance.now();
      const data = await call(request);
      return { ms: performance.now() - t, data };
    }));
    const wallMs = performance.now() - start;
    const data = calls.map(r => r.data);
    workload.check(data);
    // These two fields are bound to the physical catalog. Compare all actual evidence and page flags.
    const normalized = data.map(({ snapshot, cursor, ...payload }) => payload);
    const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    if (!signatures.has(workload.id)) {
      assert.equal(layout, 'current', 'Reference run failed; cannot verify layout equivalence');
      signatures.set(workload.id, digest);
    }
    assert.equal(digest, signatures.get(workload.id), 'Query results changed');
    return { wallMs, requestMs: calls.map(r => r.ms) };
  }
  try {
    const start = performance.now();
    await client.connect(transport);
    const startupMs = performance.now() - start;
    assert.equal((await meter('start')).key, key, 'Release changed during benchmark');
    const first = await round();
    const firstResources = await meter('stop');
    for (let i = 0; i < warmup; i++) await round();
    await meter('start');
    const samples = [];
    for (let i = 0; i < iterations; i++) samples.push(await round());
    const resources = await meter('stop');
    await meter('trace');
    await round();
    const io = await meter('reads');
    const isPage = workload.calls[0].name === 'syntax_search' && workload.calls[0].arguments.return.mode !== 'count';
    if (isPage) assert.equal(io.statements.length, 3, 'Expected match, evidence and text reads');
    const measurement = { layout, id: workload.id, digest: signatures.get(workload.id),
      startupMs, first, firstResources, samples, resources, io };
    const summary = summarize(measurement);
    results.measurements.push({ ...measurement, summary });
    console.log(`${layout.padEnd(12)} ${workload.id.padEnd(19)} p50 ${summary.p50.toFixed(1)} ms, ` +
      `p95 ${summary.p95.toFixed(1)} ms, CPU ${summary.cpuMs.toFixed(1)} ms, ` +
      `RSS ${summary.peakMiB.toFixed(1)} MiB, ${io.files} files / ${io.bytes} B`);
  } finally {
    await client.close();
  }
}

await mkdir(output, { recursive: true });
console.log(`Output: ${output}`);
for (const name of names) {
  const dir = name === 'current' ? null : await mkdtemp(join(tmpdir(), 'nuberea-bench-'));
  const root = dir ? pathToFileURL(`${dir}/`) : current;
  try {
    const built = dir ? await buildLayout(layouts[name], root, results.catalogs.current.key, new Set(['hebrew', 'greek'])) : null;
    const catalog = await inventory(root);
    if (built) assert.equal(catalog.key, built.key);
    const lookup = await lookupProbe(root);
    results.catalogs[name] = { ...catalog, layout: layouts[name], buildMs: built?.buildMs ?? null, lookup };
    for (const workload of workloads) {
      try {
        await runCase(name, root, catalog.key, workload);
      } catch (error) {
        const message = `${name}/${workload.id}: ${error.message}`;
        console.error(message);
        results.failures.push(message);
      }
    }
  } finally {
    if (dir) await rm(dir, { recursive: true });
  }
}
results.finished = new Date().toISOString();
await writeFile(join(output, 'metrics.json'), JSON.stringify(results, null, 2));
await writeFile(join(output, 'report.html'), reportHtml(results));
if (results.failures.length) process.exitCode = 1;
