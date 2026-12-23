// Untimed differential conformance against Context-Fabric 0.6.0 for both DuckLake engines.
// Usage: npm run conformance [-- --cases id1,id2] [--corpus hebrew,greek] [--no-rust]
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { conformanceCases } from './conformance-cases.mjs';
import { prepareFabric } from './fabric.mjs';
import { inventory } from './layouts.mjs';

const args = process.argv.slice(2);
const option = name => args.includes(name) ? new Set(args[args.indexOf(name) + 1].split(',')) : null;
const pick = option('--cases');
const corpora = option('--corpus');
const rust = !args.includes('--no-rust');
const cases = conformanceCases.filter(c => (!pick || pick.has(c.id)) && (!corpora || corpora.has(c.corpus)));
const root = new URL('../data/', import.meta.url);
const { key } = await inventory(root);
const dirs = new Map();
for (const corpus of new Set(cases.map(c => c.corpus))) dirs.set(corpus, (await prepareFabric(corpus, key)).dir);

const tuples = fileURLToPath(new URL('./cf_tuples.py', import.meta.url));
const python = process.env.CF_PYTHON ?? fileURLToPath(new URL('../.venv-cf/bin/python', import.meta.url));
function fabric(dir, input) {
  const data = JSON.parse(execFileSync(python, ['-I', tuples, dir], { input: JSON.stringify(input), encoding: 'utf8', timeout: 300_000 }));
  if (data.version !== '0.6.0') throw new Error('Use the pinned Context-Fabric runtime');
  return data;
}
const worker = fileURLToPath(new URL('./direct.mjs', import.meta.url));
const binary = fileURLToPath(new URL('../rust/target/release/tf-lake', import.meta.url));
function ours(native, request, expected) {
  const input = JSON.stringify({ request, expected, iterations: 1, warmup: 0, key });
  try {
    const out = execFileSync(native ? binary : process.execPath,
      native ? ['--bench', fileURLToPath(root)] : [worker, root.href],
      { input, encoding: 'utf8', timeout: 300_000, stdio: ['pipe', 'pipe', 'pipe'] });
    return { digest: JSON.parse(out).digest };
  } catch (error) {
    const text = String(error.stderr || error.message);
    const counted = text.match(/(\d+) !== (\d+)|left: (\d+)|actual: (\d+)|Expected values to be strictly equal:\s+(\d+) !== (\d+)/);
    return { error: text.split('\n').find(l => /Error|assert|expected|panick/i.test(l))?.trim() ?? text.slice(0, 200), counted };
  }
}

// The template itself, through the engines' front end: unnamed atoms are _1, _2, ... in template order.
const fromTemplate = c => ({
  ...c.request, pattern: c.template,
  return: { ...c.request.return, unit: /^\s*([A-Za-z_]\w*):/.exec(c.template)?.[1] ?? '_1' },
});
const engines = [['ts', false], ...(rust ? [['rust', true]] : [])];
const columns = engines.flatMap(([name, native]) => [[name, native, c => c.request], [`${name}Template`, native, fromTemplate]]);
const results = [];
for (const c of cases) {
  const cf = fabric(dirs.get(c.corpus), { template: c.template });
  const row = { id: c.id, corpus: c.corpus, feature: c.feature, template: c.template, cf: cf.count, cfSample: cf.sample };
  for (const [name, native, request] of columns) {
    const got = ours(native, request(c), cf.count);
    row[name] = got.error ? `MISMATCH: ${got.error}` : got.digest === cf.digest ? 'match' : 'DIGEST MISMATCH';
  }
  results.push(row);
  console.log(`${c.id.padEnd(24)} ${String(cf.count).padStart(7)}  ${columns.map(([name]) => `${name}=${row[name]}`).join('  ')}`);
}
const out = fileURLToPath(new URL(`../bench-results/conformance-${new Date().toISOString().replaceAll(':', '-')}/`, import.meta.url));
await mkdir(out, { recursive: true });
await writeFile(`${out}results.json`, JSON.stringify({ key, contextFabric: '0.6.0', results }, null, 2));
const failed = results.filter(r => columns.some(([name]) => r[name] !== 'match'));
console.log(`${results.length - failed.length}/${results.length} cases identical. ${out}results.json`);
process.exitCode = failed.length ? 1 : 0;
