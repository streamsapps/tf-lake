// Publish pinned Text-Fabric projections as one DuckLake release.
// Usage: npm run setup [-- --profiles hebrew,greek]   (default: both; "all" for every profile in graph/profiles)
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DuckDBInstance } from '@duckdb/node-api';
import {
  availableProfiles, excludedColumns, indexSql, inferProfile, literal, loadOverride, sourcePath,
} from './graph/profile.mjs';
import { validateGraph, validateIndex } from './graph/validate-structural-graph.mjs';

const args = process.argv.slice(2);
const listed = args.includes('--profiles') ? args[args.indexOf('--profiles') + 1] : 'hebrew,greek';
const defaults = ['hebrew', 'greek'];
// "all": the commercially licensed defaults first, then every other override alphabetically.
const names = listed === 'all'
  ? [...defaults, ...(await availableProfiles()).filter(n => !defaults.includes(n))] : listed.split(',');
const overrides = await Promise.all(names.map(loadOverride));
const root = fileURLToPath(new URL('./data/', import.meta.url));
const key = randomUUID();
const dir = join(root, key);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function stage(c, o) {
  const file = sourcePath(o);
  const bytes = await readFile(file);
  if (hash(bytes) !== o.sha256) throw new Error(`${o.profile}: source digest mismatch for ${o.version}`);
  const schema = (await c.runAndReadAll('DESCRIBE SELECT * FROM read_parquet(?, hive_partitioning=false)', [file])).getRows();
  const excluded = excludedColumns(schema, o);
  const without = excluded.length ? ` EXCLUDE (${excluded.map(k => `"${k.replaceAll('"', '""')}"`).join(', ')})` : '';
  // Validate the same bytes that will be inserted, even if the source path is replaced.
  await c.run(`CREATE OR REPLACE TEMP TABLE graph_input AS SELECT *${without} FROM read_parquet(?, hive_partitioning=false)`, [file]);
  if (hash(await readFile(file)) !== o.sha256) throw new Error(`${o.profile}: input changed while staging`);
  const descriptor = await inferProfile(c, o, file, excluded);
  const counts = await validateGraph(c, descriptor, o.expect);

  const table = `nuberea.${o.relation}`;
  await c.run(`CREATE SCHEMA IF NOT EXISTS nuberea.${o.relation.split('.')[0]}`);
  await c.run(`CREATE TABLE ${table} AS FROM graph_input LIMIT 0`);
  const layout = o.layout ?? { partition: '__tf_otype', sort: '__tf_node ASC' };
  await c.run(`ALTER TABLE ${table} SET PARTITIONED BY (${layout.partition})`);
  await c.run(`ALTER TABLE ${table} SET SORTED BY (${layout.sort})`);
  await c.runAndReadAll(`INSERT INTO ${table} FROM graph_input`);

  await c.run(`CREATE OR REPLACE TEMP TABLE slot_input AS ${indexSql(descriptor)}`);
  await validateIndex(c, descriptor);
  const index = `nuberea.${descriptor.index}`;
  await c.run(`CREATE TABLE ${index} AS FROM slot_input LIMIT 0`);
  await c.run(`ALTER TABLE ${index} SET SORTED BY (slot ASC)`);
  await c.runAndReadAll(`INSERT INTO ${index} FROM slot_input`);
  await c.run('DROP TABLE graph_input');
  await c.run('DROP TABLE slot_input');
  const { profile, contract, dataset, version, sha256, licence, commercial, attribution, relation, ...rest } = descriptor;
  return {
    profile, contract, dataset, version, sha256, licence, commercial, attribution, relation,
    nodes: counts.nodes, slots: counts.slots, ...rest,
  };
}

await mkdir(dir, { recursive: true });
const db = await DuckDBInstance.create(':memory:', { threads: '4' });
const c = await db.connect();
try {
  await c.run('INSTALL ducklake');
  await c.run('LOAD ducklake');
  await c.run(`SET temp_directory = ${literal(join(dir, 'spill'))}`);
  await c.run(`ATTACH ${literal(`ducklake:${join(dir, 'catalog.duckdb')}`)} AS nuberea (DATA_PATH ${literal(join(dir, 'parquet'))})`);
  await c.run('BEGIN');
  const profiles = {};
  try {
    for (const o of overrides) {
      profiles[o.profile] = await stage(c, o);
      console.log(`${o.profile}: staged ${profiles[o.profile].nodes} nodes (${o.licence})`);
    }
    await c.run(`CREATE TABLE nuberea.main.release AS SELECT ${literal(key)} AS catalog_key,
      ${literal(hash(JSON.stringify(profiles)))} AS descriptor_digest`);
    await c.runAndReadAll('COMMIT');
  } catch (error) {
    await c.run('ROLLBACK');
    throw error;
  }
  // Each run owns a fresh catalog with exactly one data commit.
  const snapshots = (await c.runAndReadAll('SELECT snapshot_id FROM nuberea.snapshots() WHERE snapshot_id > 0')).getRows();
  if (snapshots.length !== 1) throw new Error('Unexpected catalog history');
  const snapshot = String(snapshots[0][0]);
  for (const [name, profile] of Object.entries(profiles)) {
    await c.run(`CREATE OR REPLACE TEMP VIEW graph_input AS FROM nuberea.${profile.relation} AT (VERSION => ${snapshot})`);
    await c.run(`CREATE OR REPLACE TEMP VIEW slot_input AS FROM nuberea.${profile.index} AT (VERSION => ${snapshot})`);
    const result = await validateGraph(c, profile, overrides.find(o => o.profile === name).expect);
    await validateIndex(c, profile);
    if (result.nodes !== profile.nodes || result.slots !== profile.slots) throw new Error('Published counts changed');
    console.log(`${name}: ${result.nodes} nodes, ${result.slots} slots, snapshot ${snapshot}`);
  }
  const staged = join(dir, 'release.json');
  await writeFile(staged, JSON.stringify({ key, snapshot, profiles }, null, 2));
  await rename(staged, join(root, 'active.json'));
} finally {
  c.closeSync();
  db.closeSync();
}
