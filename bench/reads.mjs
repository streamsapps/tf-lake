import assert from 'node:assert/strict';
import { openCatalog } from '../dist/engine.js';

export async function startTrace(c) {
  await c.run('CALL truncate_duckdb_logs()');
  await c.run("CALL enable_logging('FileSystem')");
}

export async function endTrace(c) {
  await c.run('CALL disable_logging()');
  const logs = await c.runAndReadAll(`WITH events AS (
    SELECT context_id, message::JSON j FROM duckdb_logs() WHERE type = 'FileSystem'
  ) SELECT grouping(query_id), query_id, count(*), count(DISTINCT j->>'path'), sum((j->>'bytes')::BIGINT)
    FROM events LEFT JOIN duckdb_log_contexts() USING (context_id)
    WHERE (j->>'op')='READ' AND ends_with(j->>'path', '.parquet')
    GROUP BY GROUPING SETS ((), (query_id)) ORDER BY 1 DESC, 2`);
  const [total, ...statements] = logs.getRows();
  assert.ok(total[2] && total[4] !== null, 'No Parquet reads recorded; cannot compare I/O');
  assert.ok(statements.every(row => row[1] !== null), 'Unattributed DuckDB reads');
  const metrics = ([, , reads, files, bytes]) => ({ reads: Number(reads), files: Number(files), bytes: Number(bytes) });
  return { ...metrics(total), statements: statements.map(metrics) };
}

// Isolate partition pruning from the full search path. These are the known nodes of
// the two example bindings, not a rule for deriving books from arbitrary node IDs.
export async function lookupProbe(root) {
  const { db, release } = await openCatalog(root);
  const c = await db.connect();
  const ids = [660640, 354043, 660641, 354045, 752279, 464529, 752280, 464531];
  const stats = {};
  let reference;
  try {
    for (const [name, filters] of Object.entries({
      ids: '', type: "AND __tf_otype IN ('wg','morpheme')", book: "AND book_id IN ('Isa','Mic')",
      both: "AND __tf_otype IN ('wg','morpheme') AND book_id IN ('Isa','Mic')",
    })) {
      await startTrace(c);
      const rows = (await c.runAndReadAll(`SELECT * FROM nuberea.treebank.macula_hebrew AT (VERSION => ${release.snapshot})
        WHERE __tf_node IN (${ids.map(() => '?').join(',')}) ${filters} ORDER BY __tf_node`, ids.map(BigInt))).getRowObjectsJson();
      stats[name] = await endTrace(c);
      assert.equal(rows.length, ids.length);
      reference ??= rows;
      assert.deepEqual(rows, reference, `Pruning changed ${name} lookup rows`);
    }
    return stats;
  } finally {
    c.closeSync();
    db.closeSync();
  }
}
