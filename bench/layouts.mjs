import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { openCatalog } from '../dist/engine.js';

// Candidate layouts for the Macula treebanks (the published release keeps graph/profiles/*.json layouts).
export const layouts = {
  current: { partition: 'book_id', sort: 'sentence_id, node-type priority, __tf_node' },
  'type-node': { partition: '__tf_otype', sort: '__tf_node' },
  'type-lemma': { partition: '__tf_otype', sort: 'lemma, __tf_node' },
  'book-type': { partition: 'book_id, __tf_otype', sort: '__tf_node' },
};

const quote = s => `'${s.replaceAll("'", "''")}'`;

// Read the pinned source, never write into the application's active catalog.
// `corpora` limits the copy to the profiles a benchmark queries.
export async function buildLayout(layout, root, expectedKey, corpora) {
  const { db, release } = await openCatalog();
  const c = await db.connect();
  const key = randomUUID();
  const dir = fileURLToPath(new URL(`${key}/`, root));
  const start = performance.now();
  try {
    assert.equal(release.key, expectedKey, 'Active release changed during comparison');
    await mkdir(dir, { recursive: true });
    // Sorting a full graph on 2.0.1 can exceed the query workers' 512 MB spill limit.
    await c.run(`SET temp_directory = ${quote(`${dir}spill`)}`);
    await c.run("SET max_temp_directory_size = '2GB'");
    await c.run(`ATTACH ${quote(`ducklake:${dir}catalog.duckdb`)} AS candidate (DATA_PATH ${quote(`${dir}parquet`)})`);
    // Only profiles that have every column the layout names (book_id, lemma) are rebuilt.
    const named = [...`${layout.partition},${layout.sort}`.matchAll(/[a-z_][a-z0-9_]*/g)].map(m => m[0]);
    const profiles = {};
    for (const [corpus, p] of Object.entries(release.profiles)) {
      if (corpora && !corpora.has(corpus)) continue;
      const columns = new Set(Object.values(p.fields).flatMap(Object.keys));
      if (named.every(n => n.startsWith('__tf_') || columns.has(n))) profiles[corpus] = p;
    }
    assert.ok(Object.keys(profiles).length, 'No published profile has the columns this layout needs');
    await c.run('BEGIN');
    for (const schema of new Set(Object.values(profiles).map(p => p.relation.split('.')[0]))) {
      await c.run(`CREATE SCHEMA candidate.${schema}`);
    }
    for (const { relation, index, nodes, slots } of Object.values(profiles)) {
      for (const [name, partition, sort, rows] of [[relation, layout.partition, layout.sort, nodes], [index, null, 'slot', slots]]) {
        const source = `nuberea.${name} AT (VERSION => ${release.snapshot})`;
        const table = `candidate.${name}`;
        await c.run(`CREATE TABLE ${table} AS FROM ${source} LIMIT 0`);
        if (partition) await c.run(`ALTER TABLE ${table} SET PARTITIONED BY (${partition})`);
        await c.run(`ALTER TABLE ${table} SET SORTED BY (${sort})`);
        await c.runAndReadAll(`INSERT INTO ${table} FROM ${source}`);
        const count = await c.runAndReadAll(`SELECT count(*) FROM ${table}`);
        assert.equal(String(count.value(0, 0)), rows, `Incomplete layout: ${table}`);
      }
    }
    const digest = createHash('sha256').update(JSON.stringify(profiles)).digest('hex');
    await c.run(`CREATE TABLE candidate.main.release AS SELECT '${key}' AS catalog_key, '${digest}' AS descriptor_digest`);
    await c.runAndReadAll('COMMIT');
    const snapshots = (await c.runAndReadAll('SELECT snapshot_id FROM candidate.snapshots() WHERE snapshot_id > 0')).getRows();
    assert.equal(snapshots.length, 1);
    const snapshot = String(snapshots[0][0]);
    await writeFile(new URL('active.json', root), JSON.stringify({ key, snapshot, profiles }));
    return { key, buildMs: performance.now() - start };
  } finally {
    c.closeSync();
    db.closeSync();
  }
}

export async function inventory(root) {
  const { db, release } = await openCatalog(root);
  const c = await db.connect();
  try {
    const tables = {};
    for (const { profile, relation, version, nodes, sha256 } of Object.values(release.profiles)) {
      const [schema, table] = relation.split('.');
      const files = await c.runAndReadAll(`SELECT count(*), sum(data_file_size_bytes)
        FROM ducklake_list_files('nuberea', '${table}', schema => '${schema}', snapshot_version => ${release.snapshot})`);
      tables[profile] = { nodes, version, sha256, files: Number(files.value(0, 0)), bytes: Number(files.value(1, 0)) };
    }
    const settings = await c.runAndReadAll(`SELECT version(), extension_version, current_setting('threads'),
      current_setting('memory_limit') FROM duckdb_extensions() WHERE extension_name='ducklake'`);
    const [[duckdb, ducklake, threads, memoryLimit]] = settings.getRowsJson();
    return { key: release.key, snapshot: release.snapshot, tables, duckdb, ducklake, threads, memoryLimit };
  } finally {
    c.closeSync();
    db.closeSync();
  }
}
