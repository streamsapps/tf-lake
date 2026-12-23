import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { describeSchema, searchSchema, filterOps, limits, operators } from '../dist/contract.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = join(root, 'rust');
const tools = join(root, '.rust-tools');
const env = { ...process.env };
if (existsSync(join(tools, 'cargo/bin/cargo'))) {
  env.CARGO_HOME = join(tools, 'cargo');
  env.RUSTUP_HOME = join(tools, 'rustup');
  env.PATH = join(tools, 'cargo/bin') + delimiter + env.PATH;
}
env.DUCKDB_LIB_DIR = join(root, `node_modules/@duckdb/node-bindings-${process.platform}-${process.arch}`);
if (!existsSync(env.DUCKDB_LIB_DIR)) throw new Error(`Missing DuckDB binary directory ${env.DUCKDB_LIB_DIR}`);
const options = { io: 'input', reused: 'ref' };
const contract = {
  search: z.toJSONSchema(searchSchema, options), describe: z.toJSONSchema(describeSchema, options),
  limits, operators: [...operators, 'edge', 'feature'], filters: filterOps,
};
mkdirSync(join(dir, 'target'), { recursive: true });
const schema = join(dir, 'target/contract.json');
const json = JSON.stringify(contract);
if (!existsSync(schema) || readFileSync(schema, 'utf8') !== json) writeFileSync(schema, json);
const child = spawnSync('cargo', process.argv.slice(2), { cwd: dir, env, stdio: 'inherit' });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
