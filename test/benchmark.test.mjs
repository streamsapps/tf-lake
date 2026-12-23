import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarize } from '../bench/summary.mjs';
import { pairedCases } from '../bench/paired-cases.mjs';
import { openCatalog } from '../dist/engine.js';
import { compileBindings } from '../dist/compiler.js';
import { searchSchema } from '../dist/contract.js';

test('benchmark separates burst wall percentiles, server CPU and individual request throughput', () => {
  const samples = Array.from({ length: 100 }, (_, i) => ({
    wallMs: 100 - i, requestMs: [0.1, 0.2, 0.3],
  }));
  const resources = {
    userMs: 6000, systemMs: 2000, wallMs: 5100,
    sampledPeakRssBytes: 128 * 1024 ** 2, processHighWaterBytes: 160 * 1024 ** 2,
  };
  assert.deepEqual(summarize({ samples, resources }), {
    p50: 50, p95: 95, p99: 99, meanMs: 50.5, cpuMs: 80, cores: 8000 / 5100,
    peakMiB: 128, highWaterMiB: 160, requestsPerSec: 300000 / 5100,
  });
});

test('the direct benchmark materializes complete ordered-variable tuples, not an MCP page', async () => {
  const { db, release } = await openCatalog();
  const c = await db.connect();
  try {
    const { request } = pairedCases.find(w => w.id === 'gr-pp');
    const args = searchSchema.parse({ ...request, limit: 1 });
    const p = release.profiles.greek;
    const plan = compileBindings(args, p, `nuberea.${p.relation} AT (VERSION => ${release.snapshot})`,
      `nuberea.${p.index} AT (VERSION => ${release.snapshot})`);
    const rows = (await c.runAndReadAll(plan.sql, plan.params)).getRows();
    assert.equal(rows.length, 3127);
    assert.equal(new Set(rows.map(([group]) => group)).size, 2983);
    assert.ok(rows.some(([group, word]) => group === 210787n && word === 296n));
  } finally {
    c.closeSync();
    db.closeSync();
  }
});
