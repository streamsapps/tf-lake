import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { Engine, openCatalog } from '../dist/engine.js';
import { createServer } from '../dist/server.js';

const run = promisify(execFile);
const remote = fileURLToPath(new URL('../bench/remote.mjs', import.meta.url));

// The real tools over stateless Streamable HTTP behind a bearer token, as the hosted gateway serves them.
async function serve(engine, token) {
  const server = httpServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer realm="mcp"' }).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = new Request(new URL(req.url, 'http://127.0.0.1'), {
      method: req.method, body: chunks.length ? Buffer.concat(chunks) : undefined,
      headers: Object.entries(req.headers).filter(([, value]) => typeof value === 'string'),
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const mcp = createServer(engine);
    await mcp.connect(transport);
    const response = await transport.handleRequest(request);
    const body = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(body);
    await mcp.close();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

test('the remote runner times workloads and checks conformance counts through an authenticated endpoint', async () => {
  const { db, release } = await openCatalog();
  // Borrowed connections, as in the hosted shared-lake mode: per-request servers must not close the instance.
  const server = await serve(new Engine({ connect: () => db.connect() }, release), 'bench-token');
  const dir = await mkdtemp(join(tmpdir(), 'nuberea-remote-'));
  let output;
  try {
    // gr-subjref carries a wrong reference count, so the run must report it and fail.
    const expected = join(dir, 'results.json');
    await writeFile(expected, JSON.stringify({ key: release.key, contextFabric: '0.6.0', results: [
      { id: 'gr-three-level', cf: 2613 }, { id: 'he-subj-number', cf: 6206 }, { id: 'gr-subjref', cf: 1 },
    ] }));
    const failed = await run(process.execPath, [remote,
      '--endpoint', `http://127.0.0.1:${server.address().port}/mcp`, '--suite', 'all',
      '--cases', 'discovery-burst,he-lemma,gr-verses,gr-three-level,he-subj-number,gr-subjref',
      '--iterations', '2', '--warmup', '0', '--expected', expected, '--no-open',
    ], { env: { ...process.env, NUBEREA_MCP_TOKEN: 'bench-token' } }).then(() => null, error => error);
    assert.ok(failed, 'A count that differs from the reference must fail the run');
    output = /Output: (.+)\n/.exec(failed.stdout)[1];
    const metrics = JSON.parse(await readFile(join(output, 'metrics.json'), 'utf8'));
    assert.deepEqual(metrics.corpora.map(c => c.corpus).sort(), ['greek', 'hebrew']);
    assert.deepEqual(metrics.measurements.map(m => [m.id, m.samples.length]),
      [['discovery-burst', 2], ['he-lemma', 2], ['gr-verses', 2]]);
    assert.equal(metrics.measurements[0].first.requestMs.length, 3);
    assert.deepEqual(metrics.conformance.map(r => [r.id, r.count, r.status]), [
      ['gr-three-level', 2613, 'match'], ['he-subj-number', 6206, 'match'], ['gr-subjref', 20372, 'mismatch'],
    ]);
    assert.deepEqual(metrics.failures, ['gr-subjref: mismatch']);
    assert.equal(metrics.snapshotAtEnd, metrics.snapshot);
  } finally {
    server.close();
    db.closeSync();
    await rm(dir, { recursive: true });
    if (output) await rm(output, { recursive: true });
  }
});
