import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { searchSchema } from '../dist/contract.js';
import { compileBindings } from '../dist/compiler.js';
import { fromTemplate, openCatalog } from '../dist/engine.js';

function compareRows(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

const { request, expected, iterations, warmup, key } = JSON.parse(readFileSync(0, 'utf8'));
const start = performance.now();
const { db, release } = await openCatalog(new URL(process.argv[2]));
const c = await db.connect();
try {
  const openMs = performance.now() - start;
  const openRssBytes = process.memoryUsage.rss();
  const profile = release.profiles[request.corpus];
  assert.equal(release.key, key);
  assert.equal(request.version, profile.version);
  const source = `nuberea.${profile.relation} AT (VERSION => ${release.snapshot})`;
  const slots = `nuberea.${profile.index} AT (VERSION => ${release.snapshot})`;
  const samples = [];
  let digest;
  for (let i = 0; i < 1 + warmup + iterations; i++) {
    const before = process.resourceUsage();
    const t = performance.now();
    const parsed = searchSchema.parse(request);
    const pattern = typeof parsed.pattern === 'string' ? fromTemplate(parsed.pattern, profile) : parsed.pattern;
    const plan = compileBindings({ ...parsed, pattern }, profile, source, slots);
    const result = await c.runAndReadAll(plan.sql, plan.params);
    const rows = result.getRows();
    const wallMs = performance.now() - t;
    const after = process.resourceUsage();
    result.closeSync();
    if (i === 0 || i > warmup) samples.push({
      wallMs, userMs: (after.userCPUTime - before.userCPUTime) / 1000,
      systemMs: (after.systemCPUTime - before.systemCPUTime) / 1000, rssBytes: process.memoryUsage.rss(),
      peakBytes: after.maxRSS * 1024, majorFaults: after.majorPageFault - before.majorPageFault,
    });
    assert.equal(rows.length, expected);
    const tuples = rows.sort(compareRows).map(row => row.map(id => {
      assert.ok(typeof id === 'bigint' && Number.isSafeInteger(Number(id)));
      return Number(id);
    }));
    const actual = createHash('sha256').update(JSON.stringify(tuples)).digest('hex');
    digest ??= actual;
    assert.equal(actual, digest, 'Inconsistent DuckLake tuples');
  }
  console.log(JSON.stringify({ openMs, openRssBytes, first: samples.shift(), samples, digest }));
} finally {
  c.closeSync();
  db.closeSync();
}
