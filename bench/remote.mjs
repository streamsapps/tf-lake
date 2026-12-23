// Run the benchmark workloads, and optionally the conformance cases, against a hosted
// NuBerea MCP endpoint (https://mcp.nubereappe.com/mcp in dev, https://mcp.nuberea.com/mcp
// in prod) instead of a local stdio process.
//
//   npm run bench:mcp -- --endpoint https://mcp.nuberea.com/mcp [--suite workloads|conformance|all]
//     [--cases id1,id2] [--iterations 5] [--warmup 1] [--expected results.json] [--no-open]
//
// Sign-in uses the endpoint's OAuth flow in your browser: dynamic client registration,
// PKCE S256 and a loopback callback with a checked state. Set NUBEREA_MCP_TOKEN (or the
// variable named by --token-env) to an access token to run without a browser. Tokens stay
// in memory. The account needs the entitlement for the structural tools.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, cpus, platform, release } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import { cases } from './cases.mjs';
import { conformanceCases } from './conformance-cases.mjs';
import { latencyStats } from './summary.mjs';

const { values } = parseArgs({ allowNegative: true, options: {
  endpoint: { type: 'string' },
  suite: { type: 'string', default: 'workloads' },
  cases: { type: 'string' },
  iterations: { type: 'string', default: '5' },
  warmup: { type: 'string', default: '1' },
  expected: { type: 'string' },
  'token-env': { type: 'string', default: 'NUBEREA_MCP_TOKEN' },
  'callback-port': { type: 'string', default: '0' },
  open: { type: 'boolean', default: true },
} });

function integer(value, min, max, name) {
  const n = Number(value);
  assert.ok(Number.isInteger(n) && n >= min && n <= max, `--${name} must be ${min}..${max}`);
  return n;
}
assert.ok(values.endpoint, 'Pass --endpoint, for example https://mcp.nuberea.com/mcp');
const endpoint = new URL(values.endpoint);
assert.ok(endpoint.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(endpoint.hostname),
  'The endpoint must use HTTPS');
const iterations = integer(values.iterations, 1, 1000, 'iterations');
const warmup = integer(values.warmup, 0, 1000, 'warmup');
const callbackPort = integer(values['callback-port'], 0, 65535, 'callback-port');
const suites = values.suite === 'all' ? ['workloads', 'conformance'] : [values.suite];
for (const s of suites) assert.ok(['workloads', 'conformance'].includes(s), '--suite must be workloads, conformance or all');
const pool = [...(suites.includes('workloads') ? cases : []), ...(suites.includes('conformance') ? conformanceCases : [])];
const picked = values.cases ? new Set(values.cases.split(',')) : null;
for (const id of picked ?? []) assert.ok(pool.some(c => c.id === id), `Unknown case ${id} in --suite ${values.suite}`);
const chosen = list => list.filter(c => pool.includes(c) && (!picked || picked.has(c.id)));
const workloads = chosen(cases);
const conformance = chosen(conformanceCases);

// Context-Fabric reference counts from a local `npm run conformance` report.
async function reference() {
  let file = values.expected;
  if (!file) {
    const dir = fileURLToPath(new URL('../bench-results/', import.meta.url));
    const latest = (await readdir(dir).catch(() => [])).filter(n => n.startsWith('conformance-')).sort().at(-1);
    assert.ok(latest, 'No conformance report found: run npm run conformance, or pass --expected <results.json>');
    file = join(dir, latest, 'results.json');
  }
  const report = JSON.parse(await readFile(file, 'utf8'));
  return { file, contextFabric: report.contextFabric, key: report.key,
    counts: new Map(report.results.map(r => [r.id, r.cf])) };
}
const expected = conformance.length ? await reference() : null;

function openBrowser(url) {
  if (!values.open) return;
  const [command, args] = platform() === 'darwin' ? ['open', [url]]
    : platform() === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

// Loopback receiver for the authorization response (RFC 8252).
async function loopback(port, state) {
  let settle;
  const result = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/callback') { res.writeHead(404).end(); return; }
    const failure = url.searchParams.get('error')
      ?? (url.searchParams.get('state') === state ? null : 'state mismatch');
    res.writeHead(failure ? 400 : 200, { 'Content-Type': 'text/plain; charset=utf-8' })
      .end(failure ? `Sign-in failed: ${failure}. You can close this tab.` : 'Signed in. You can close this tab.');
    if (failure) settle.reject(new Error(`Authorization failed: ${failure}`));
    else settle.resolve(url.searchParams);
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  const timer = setTimeout(() => settle.reject(new Error('Timed out waiting for sign-in')), 5 * 60_000);
  const close = () => { clearTimeout(timer); server.close(); };
  result.finally(close).catch(() => {});
  return { redirectUrl: `http://127.0.0.1:${server.address().port}/callback`, result, close };
}

// Read-only search needs MCP access only. The SDK requests every scope the resource advertises
// (chat and study included) ahead of the client's own, so the authorization URL is narrowed here.
const scope = 'openid email mcp';

function oauthProvider(redirectUrl, state) {
  let client; let tokens; let verifier; let discovery;
  return {
    get redirectUrl() { return redirectUrl; },
    get clientMetadata() {
      return {
        client_name: 'tf-lake benchmark', redirect_uris: [redirectUrl],
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
        token_endpoint_auth_method: 'none', scope,
      };
    },
    state: () => state,
    clientInformation: () => client,
    saveClientInformation: info => { client = info; },
    tokens: () => tokens,
    saveTokens: value => { tokens = value; },
    redirectToAuthorization: url => {
      url.searchParams.set('scope', scope);
      console.log(`Sign in to ${endpoint.origin} in your browser:\n  ${url.href}`);
      openBrowser(url.href);
    },
    saveCodeVerifier: value => { verifier = value; },
    codeVerifier: () => verifier,
    // Lets the SDK bind the callback to the authorization server it discovered.
    saveDiscoveryState: value => { discovery = value; },
    discoveryState: () => discovery,
  };
}

async function connect() {
  const client = () => new Client({ name: 'nuberea-bench-remote', version: '1.0.0' });
  const token = process.env[values['token-env']];
  if (token) {
    const c = client();
    await c.connect(new StreamableHTTPClientTransport(endpoint, { authProvider: { token: async () => token } }));
    return c;
  }
  const state = randomBytes(16).toString('base64url');
  const receiver = await loopback(callbackPort, state);
  const authProvider = oauthProvider(receiver.redirectUrl, state);
  const first = new StreamableHTTPClientTransport(endpoint, { authProvider });
  try {
    const c = client();
    await c.connect(first);
    receiver.close();
    return c;
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) { receiver.close(); throw error; }
  }
  await first.finishAuth(await receiver.result);
  const c = client();
  await c.connect(new StreamableHTTPClientTransport(endpoint, { authProvider }));
  return c;
}

function payload(name, response) {
  if (response.isError) throw new Error(`${name}: ${response.content?.[0]?.text ?? 'tool error'}`);
  if (response.structuredContent) return response.structuredContent;
  const text = response.content?.find(part => part.type === 'text')?.text;
  assert.ok(text, `${name}: empty response`);
  return JSON.parse(text);
}

const started = new Date().toISOString();
const output = fileURLToPath(new URL(
  `../bench-results/remote-${endpoint.hostname}-${started.replaceAll(':', '-')}/`, import.meta.url));
const results = {
  started, endpoint: endpoint.href, suites, iterations, warmup,
  client: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0].model,
    logicalCpus: cpus().length, node: process.version },
  reference: expected && { file: expected.file, contextFabric: expected.contextFabric, key: expected.key },
  measurements: [], conformance: [], skipped: [], failures: [],
};

const connectStart = performance.now();
const client = await connect();
results.connectMs = performance.now() - connectStart;
const tools = (await client.listTools()).tools.map(t => t.name);
for (const name of ['syntax_describe', 'syntax_search']) {
  assert.ok(tools.includes(name), `${name} is not offered to this account; check the entitlement and that structural search is enabled`);
}
const call = async request => payload(request.name, await client.callTool(request));
const describe = async () => {
  const t = performance.now();
  const data = await call({ name: 'syntax_describe', arguments: {} });
  return { ms: performance.now() - t, data };
};
const opening = await describe();
const hosted = new Map(opening.data.corpora.map(c => [c.corpus, c]));
results.snapshot = opening.data.snapshot;
results.corpora = opening.data.corpora.map(({ corpus, version, licence, slotType }) => ({ corpus, version, licence, slotType }));
results.describeMs = opening.ms;
console.log(`Endpoint ${endpoint.href}: snapshot ${results.snapshot}, ` +
  `${results.corpora.map(c => c.corpus).join(', ')}; connect ${results.connectMs.toFixed(0)} ms, ` +
  `describe ${opening.ms.toFixed(0)} ms`);

// Local cases pin local release versions; the endpoint issues its own.
function hostedCall({ name, arguments: input }) {
  const args = structuredClone(input);
  if (args.corpus && !hosted.has(args.corpus)) return null;
  if (name === 'syntax_search') args.version = hosted.get(args.corpus).version;
  return { name, arguments: args };
}
function skip(id) {
  results.skipped.push(id);
  console.log(`${id.padEnd(24)} skipped: corpus not offered by this endpoint`);
}

async function round(workload, requests) {
  const start = performance.now();
  const calls = await Promise.all(requests.map(async request => {
    const t = performance.now();
    const data = await call(request);
    return { ms: performance.now() - t, data };
  }));
  const wallMs = performance.now() - start;
  workload.check(calls.map(c => c.data));
  return { wallMs, requestMs: calls.map(c => c.ms) };
}

async function measureWorkload(workload) {
  const requests = workload.calls.map(hostedCall);
  if (requests.includes(null)) return skip(workload.id);
  try {
    const first = await round(workload, requests);
    for (let i = 0; i < warmup; i++) await round(workload, requests);
    const samples = [];
    for (let i = 0; i < iterations; i++) samples.push(await round(workload, requests));
    const summary = latencyStats(samples);
    results.measurements.push({ id: workload.id, first, samples, summary });
    console.log(`${workload.id.padEnd(24)} first ${first.wallMs.toFixed(0)} ms, ` +
      `p50 ${summary.p50.toFixed(0)} ms, p95 ${summary.p95.toFixed(0)} ms`);
  } catch (error) {
    results.failures.push(`${workload.id}: ${error.message}`);
    console.error(`${workload.id}: ${error.message}`);
  }
}

// Counts, not tuple digests: paging every binding over the network would dominate the run.
async function checkConformance(c) {
  const request = hostedCall({ name: 'syntax_search', arguments: {
    ...c.request, return: { mode: 'count', unit: c.request.return.unit, measure: 'bindings' },
  } });
  if (!request) return skip(c.id);
  const want = expected.counts.get(c.id);
  const row = { id: c.id, corpus: c.corpus, feature: c.feature, expected: want ?? null };
  const t = performance.now();
  try {
    const data = await call(request);
    Object.assign(row, { count: data.count, exact: data.exact });
    row.status = want === undefined ? 'no-reference' : data.exact === true && data.count === want ? 'match' : 'mismatch';
  } catch (error) {
    Object.assign(row, { status: 'rejected', error: error.message.slice(0, 500) });
  }
  row.ms = performance.now() - t;
  results.conformance.push(row);
  if (row.status !== 'match') results.failures.push(`${c.id}: ${row.status}${row.error ? ` (${row.error})` : ''}`);
  console.log(`${c.id.padEnd(24)} ${String(row.count ?? '-').padStart(7)} / ${String(row.expected ?? '-').padStart(7)}  ` +
    `${row.status.padEnd(12)} ${row.ms.toFixed(0)} ms`);
}

await mkdir(output, { recursive: true });
console.log(`Output: ${output}`);
try {
  for (const workload of workloads) await measureWorkload(workload);
  if (conformance.length) console.log(`Conformance reference: ${expected.file}`);
  for (const c of conformance) await checkConformance(c);
  const closing = await describe();
  results.snapshotAtEnd = closing.data.snapshot;
  if (results.snapshotAtEnd !== results.snapshot) {
    results.failures.push(`Snapshot changed during the run (${results.snapshot} -> ${results.snapshotAtEnd})`);
  }
} finally {
  await client.close();
}
results.finished = new Date().toISOString();
await writeFile(join(output, 'metrics.json'), JSON.stringify(results, null, 2));
const tally = status => results.conformance.filter(r => r.status === status).length;
console.log(`${results.measurements.length} workloads measured` +
  (conformance.length ? `; conformance ${tally('match')} match, ${tally('mismatch')} mismatch, ` +
    `${tally('rejected')} rejected, ${tally('no-reference')} without reference` : '') +
  `; ${results.skipped.length} skipped, ${results.failures.length} failed`);
if (results.failures.length) process.exitCode = 1;
