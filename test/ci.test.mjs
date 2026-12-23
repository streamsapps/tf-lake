import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DuckDBInstance } from '@duckdb/node-api';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import {
  getStructuralSearchToolsList, openStructuralSearch, registerStructuralSearchTools,
} from '@streamsapps/tf-lake';
import { indexSql } from '../graph/profile.mjs';

// No gated corpus or credentials on pull request runners. Both runtimes open this real DuckLake catalog.
// Two Macula-like profiles certify containment keys; a non-commercial one exercises the generic paths.
const graph = (otype, slots, extra = {}) => ({ otype, slots, ...extra });
const fixtures = {
  hebrew: { relation: 'treebank.macula_hebrew', slotType: 'morpheme' },
  greek: { relation: 'treebank.macula_sblgnt', slotType: 'word' },
  synthetic: { relation: 'tf.synthetic', slotType: 'word', commercial: false },
};

function rowsOf(name, slotType) {
  if (name === 'synthetic') {
    return [
      graph('word', [1], { g_word: 'alpha', trailer: ' ' }), graph('word', [2], { g_word: 'gap', trailer: ' ' }),
      graph('word', [3], { g_word: 'beta', trailer: '' }),
      graph('phrase', [1, 3], { function: 'Pred', mother: [5] }), graph('phrase', [1, 2, 3], { function: 'Subj' }),
      graph('book', [1, 2, 3], { book: 'Test' }), graph('chapter', [1, 2, 3], { chapter: 1 }),
    ];
  }
  const macula = { book_id: 'Test', chapter: 1, verse: 1, sentence_id: 's1' };
  return [
    graph(slotType, [1], { ...macula, lemma: 'alpha' }), graph(slotType, [2], { ...macula, lemma: 'gap' }),
    graph(slotType, [3], { ...macula, lemma: 'beta' }),
    graph('wg', [1, 3], { ...macula, class: 'pp' }), graph('wg', [1, 2, 3], { ...macula, class: 'cl', wg_wg: [4] }),
    graph('book', [1, 2, 3], { book_id: 'Test' }), graph('chapter', [1, 2, 3], { book_id: 'Test', chapter: 1 }),
    graph('verse', [1, 2, 3], macula),
    ...(name === 'hebrew' ? [graph('compound', [1, 2], macula)] : []),
  ];
}

function descriptor(name, { relation, slotType, commercial = true }) {
  const base = {
    profile: name, contract: 'nuberea.structural-graph/2', dataset: 'synthetic', version: 'a'.repeat(40),
    sha256: '0'.repeat(64), licence: commercial ? 'CC-BY-4.0' : 'CC-BY-NC-4.0', commercial, attribution: 'CI fixture',
    relation, nodes: String(rowsOf(name, slotType).length), slots: '3', index: `${relation}_slots`, slotType,
  };
  if (name === 'synthetic') {
    return { ...base,
      sections: [{ type: 'book', feature: 'book', kind: 'VARCHAR' }, { type: 'chapter', feature: 'chapter', kind: 'BIGINT' }],
      text: { type: 'word', format: 'text-orig-full', template: '{g_word}{trailer}' }, parent: null, keys: {},
      fields: { word: { g_word: 'VARCHAR' }, phrase: { function: 'VARCHAR' }, book: { book: 'VARCHAR' }, chapter: { chapter: 'BIGINT' } },
      edges: { mother: { kind: 'link', pairs: [['phrase', 'phrase']] } }, excluded: [] };
  }
  return { ...base,
    sections: [{ type: 'book', feature: 'book_id', kind: 'VARCHAR' }, { type: 'chapter', feature: 'chapter', kind: 'BIGINT' },
      { type: 'verse', feature: 'verse', kind: 'BIGINT' }],
    text: { type: slotType, format: 'text-orig-full', template: '{text}{after}' }, parent: 'wg_wg',
    keys: { wg: ['book_id', 'sentence_id'], [slotType]: ['book_id', 'chapter', 'verse', 'sentence_id'] },
    fields: { [slotType]: { lemma: 'VARCHAR' }, wg: { class: 'VARCHAR' }, book: {}, chapter: {}, verse: {} },
    edges: { wg_wg: { kind: 'link', pairs: [['wg', 'wg']] } }, excluded: [] };
}

async function fixture(root) {
  const key = randomUUID();
  const dir = join(root, key);
  await mkdir(dir);
  const db = await DuckDBInstance.create(':memory:');
  const c = await db.connect();
  const profiles = {};
  try {
    await c.run('INSTALL ducklake');
    await c.run('LOAD ducklake');
    await c.run(`ATTACH 'ducklake:${dir.replaceAll("'", "''")}/catalog.duckdb' AS nuberea`);
    await c.run('BEGIN');
    await c.run('CREATE SCHEMA nuberea.treebank');
    await c.run('CREATE SCHEMA nuberea.tf');
    for (const [name, spec] of Object.entries(fixtures)) {
      const p = descriptor(name, spec);
      profiles[name] = p;
      const rows = rowsOf(name, spec.slotType);
      const columns = name === 'synthetic'
        ? { g_word: 'VARCHAR', trailer: 'VARCHAR', function: 'VARCHAR', book: 'VARCHAR', chapter: 'BIGINT', mother: 'BIGINT[]' }
        : { lemma: 'VARCHAR', class: 'VARCHAR', book_id: 'VARCHAR', chapter: 'BIGINT', verse: 'BIGINT', sentence_id: 'VARCHAR', wg_wg: 'BIGINT[]' };
      const value = v => v === undefined ? 'NULL' : Array.isArray(v) ? `[${v.join(',')}]` : typeof v === 'number' ? v : `'${v}'`;
      const values = rows.map((r, i) => `(${i + 1}, '${r.otype}', [${r.slots.join(',')}], ${Object.keys(columns).map(k => value(r[k])).join(', ')})`);
      await c.run(`CREATE TEMP TABLE graph_input AS
        SELECT id::BIGINT __tf_node, kind __tf_otype, slots::BIGINT[] __tf_slots, len(slots)::BIGINT __tf_slot_count,
               list_min(slots)::BIGINT __tf_first_slot, list_max(slots)::BIGINT __tf_last_slot,
               ${Object.entries(columns).map(([k, t]) => `${k}::${t} AS ${k}`).join(', ')}
               ${name === 'synthetic' ? '' : `, lemma AS text, ' ' AS "after",
               'id' token_id, 'group' wg_id, 'Test 1:1' ref, 'verb' pos, 'v' role, 'V' token_class, 'V' rule,
               NULL::BIGINT[] subjref, NULL::BIGINT[] ${name === 'hebrew' ? 'participantref' : 'referent'},
               NULL::STRUCT("target" BIGINT, "value" VARCHAR)[] frame`}
        FROM (VALUES ${values.join(', ')}) t(id, kind, slots, ${Object.keys(columns).join(', ')})`);
      await c.run(`CREATE TABLE nuberea.${spec.relation} AS FROM graph_input`);
      // The slot index is built by the same code as setup.mjs.
      await c.run(`CREATE TABLE nuberea.${p.index} AS ${indexSql(p)}`);
      await c.run('DROP TABLE graph_input');
    }
    const digest = createHash('sha256').update(JSON.stringify(profiles)).digest('hex');
    await c.run(`CREATE TABLE nuberea.main.release AS SELECT '${key}' catalog_key, '${digest}' descriptor_digest`);
    await c.runAndReadAll('COMMIT');
    const snapshot = String((await c.runAndReadAll('SELECT max(snapshot_id) FROM nuberea.snapshots()')).value(0, 0));
    await writeFile(join(root, 'active.json'), JSON.stringify({ key, snapshot, profiles }));
    return join(dir, 'catalog.duckdb');
  } finally {
    c.closeSync();
    db.closeSync();
  }
}

// The entry point loads the engines lazily, so a module left out of `files` only fails at run time.
test('every module the package ships imports only files it also ships', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const [{ files }] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: root, encoding: 'utf8' }));
  const shipped = new Set(files.map(f => f.path));
  for (const path of shipped) {
    if (!/^dist\/.+\.js$/.test(path)) continue;
    for (const [, spec] of readFileSync(join(root, path), 'utf8').matchAll(/(?:from|import\()\s*'(\.\.?\/[^']+)'/g)) {
      assert.ok(shipped.has(posix.join(posix.dirname(path), spec)), `${path} imports ${spec}, which the package does not ship`);
    }
  }
});

test('shared DuckLake pins discovery, pages and evidence and never closes the host', async t => {
  const root = await mkdtemp(join(tmpdir(), 'shared-ci-'));
  t.after(() => rm(root, { recursive: true }));
  const catalog = await fixture(root);
  const db = await DuckDBInstance.create(':memory:');
  const c = await db.connect();
  const connect = () => db.connect();
  const attach = `ATTACH 'ducklake:${catalog.replaceAll("'", "''")}' AS nuberea`;
  try {
    await c.run('LOAD ducklake');
    await c.run(attach);
    await assert.rejects(openStructuralSearch({ connect }), { code: 'version_unavailable' });
    // A host's lake holds only the Macula tables: no release row and no slot index tables.
    await c.run('DROP TABLE nuberea.main.release');
    await c.run('DROP TABLE nuberea.treebank.macula_hebrew_slots');
    await c.run('DROP TABLE nuberea.treebank.macula_sblgnt_slots');
    await c.run('DETACH nuberea');
    await c.run(`${attach} (READ_ONLY)`);
    const engine = await openStructuralSearch({ connect });
    assert.deepEqual((await engine.describe()).corpora.map(x => x.corpus), ['hebrew', 'greek']);
    const hebrew = await engine.describe({ corpus: 'hebrew' });
    assert.deepEqual(Object.keys(hebrew.fields.compound).sort(), ['__tf_node', '__tf_slot_count', 'book_id', 'lemma', 'role', 'sentence_id', 'token_class']);
    assert.equal((await engine.search({ corpus: 'hebrew', version: hebrew.version,
      pattern: { nodes: [{ id: 'c', type: 'compound' }, { id: 'm', type: 'morpheme' }],
        relations: [{ from: 'c', op: 'contains', to: 'm' }] },
      return: { mode: 'count', unit: 'm', measure: 'units' } })).count, 2);
    const { version, snapshot, slots, licence, sections, parent } = await engine.describe({ corpus: 'greek' });
    assert.equal(slots, '3');
    assert.equal(licence, 'CC-BY-4.0');
    assert.equal(parent, 'wg_wg');
    assert.deepEqual(sections.map(x => x.feature), ['book_id', 'chapter', 'verse']);
    const query = { corpus: 'greek', version, limit: 1,
      pattern: { nodes: [{ id: 'p', type: 'wg' }], relations: [] },
      return: { mode: 'bindings', unit: 'p', include_text: true } };
    const page = await engine.search(query);
    assert.equal(page.snapshot, snapshot);
    assert.deepEqual(page.rows[0].refs, ['Test 1:1']);
    assert.equal(page.rows[0].text.replace(/\s+/g, ' '), 'alpha […] beta');
    assert.equal((await engine.search({ ...query, cursor: page.cursor })).rows[0].nodes.p, '5');
    // Scopes and verse counts resolve from the slot rows when the lake has no slot index.
    const words = { ...query, limit: 10, scope: { book: 'Test', chapter: 1, verse: 1, match: 'within' },
      pattern: { nodes: [{ id: 'p', type: 'wg' }, { id: 'w', type: 'word' }], relations: [{ from: 'p', op: 'contains', to: 'w' }] } };
    assert.equal((await engine.search({ ...words, return: { mode: 'count', unit: 'p', measure: 'verses', of: 'w' } })).count, 1);
    assert.equal((await engine.search({ ...words, return: { mode: 'count', unit: 'p', measure: 'units' } })).count, 2);
    assert.equal((await engine.search({ ...words, scope: { section: ['Other'], match: 'overlap' },
      return: { mode: 'count', unit: 'p', measure: 'units' } })).count, 0);
    await engine.close();
    await assert.rejects(engine.describe(), { code: 'closed' });
    await c.run('DETACH nuberea');
    await c.run(attach);
    await c.run("UPDATE nuberea.treebank.macula_sblgnt SET lemma = 'changed' WHERE __tf_node = 1");
    await c.run('DETACH nuberea');
    await c.run(`${attach} (READ_ONLY)`);
    const next = await openStructuralSearch({ connect });
    const current = await next.describe({ corpus: 'greek' });
    assert.notEqual(current.version, version);
    await assert.rejects(next.search(query), { code: 'version_unavailable' });
    await assert.rejects(next.search({ ...query, version: current.version, cursor: page.cursor }), { code: 'invalid_pattern' });
    await next.close();
    assert.equal((await c.runAndReadAll('SELECT count(*) FROM nuberea.treebank.macula_hebrew')).value(0, 0), 9n);
  } finally {
    c.closeSync();
    db.closeSync();
  }
});

test('MCP and SDK agree on gapped membership, directed edges, witnesses and exact counts', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'structural-ci-'));
  t.after(() => rm(dataDir, { recursive: true }));
  await fixture(dataDir);
  const executables = [undefined];
  if (process.env.NUBEREA_TEST_RUST === '1') {
    executables.push(fileURLToPath(new URL('../rust/target/release/tf-lake', import.meta.url)));
  }
  for (const rustExecutable of executables) {
    const engine = await openStructuralSearch({ dataDir, rustExecutable });
    const server = new McpServer({ name: 'ci', version: '1' });
    const client = new Client({ name: 'ci', version: '1' });
    try {
      registerStructuralSearchTools(server, engine);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(a), server.connect(b)]);
      const names = tools => tools.map(({ name, description }) => [name, description]).sort();
      assert.deepEqual(names((await client.listTools()).tools), names(getStructuralSearchToolsList()));
      for (const { corpus, version, slotType } of (await engine.describe()).corpora) {
        const args = { corpus, version, limit: 1, pattern: {
          nodes: [{ id: 'c', type: 'wg' }, { id: 'p', type: 'wg' }, { id: 'w', type: slotType }],
          relations: [{ from: 'c', op: 'parent_of', to: 'p' }, { from: 'p', op: 'contains', to: 'w' }],
        }, return: { unit: 'p', mode: 'bindings', include_text: true } };
        const first = await engine.search(args);
        assert.deepEqual(first.rows[0].nodes, { c: '5', p: '4', w: '1' });
        assert.equal(first.rows[0].text.replace(/\s+/g, ' '), 'alpha […] beta');
        const second = await client.callTool({ name: 'syntax_search', arguments: { ...args, cursor: first.cursor } });
        assert.equal(second.structuredContent.rows[0].nodes.w, '3');
        assert.equal(second.structuredContent.has_more, false);
        for (const [measure, count] of [['bindings', 2], ['units', 1]]) {
          assert.equal((await engine.search({ ...args, return: { unit: 'p', mode: 'count', measure } })).count, count);
        }
        await assert.rejects(engine.search({ ...args, version: '0'.repeat(40) }), { code: 'version_unavailable' });
        // Text-Fabric operators beyond the original subset: #, ~, ##, ||, =:, :=, ::, .f#f.
        const count = async (nodes, relations) => (await engine.search({ corpus, version, pattern: { nodes, relations },
          return: { unit: nodes[0].id, mode: 'count', measure: 'bindings' } })).count;
        const slot = (id, where) => ({ id, type: slotType, ...(where ? { where } : {}) });
        assert.equal(await count([slot('w', { field: 'lemma', op: 'regex', value: '^(al|be)' })], []), 2);
        assert.equal(await count([slot('w', { field: 'lemma', op: 'ne', value: 'gap' })], []), 2);
        assert.equal(await count([{ id: 'g', type: 'wg', where: { field: 'class', op: 'ne', value: 'pp' } }], []), 1);
        const pair = [{ id: 'c', type: 'wg' }, { id: 'p', type: 'wg' }];
        for (const [op, n] of [['same_first_slot', 1], ['same_last_slot', 1], ['same_boundary', 1], ['different_slots', 1]]) {
          assert.equal(await count(pair, [{ from: 'c', op: 'parent_of', to: 'p' }, { from: 'c', op, to: 'p' }]), n, op);
        }
        assert.equal(await count([{ id: 'c', type: 'wg', where: { field: 'class', op: 'eq', value: 'cl' } }, slot('a'), slot('b')], [
          { from: 'c', op: 'contains', to: 'a' }, { from: 'c', op: 'contains', to: 'b' }, { from: 'a', op: 'disjoint', to: 'b' },
        ]), 6);
        for (const [compare, n] of [['ne', 2], ['eq', 0]]) {
          assert.equal(await count([slot('a'), slot('b')], [{ from: 'a', op: 'immediately_precedes', to: 'b' },
            { from: 'a', op: 'feature', field: 'lemma', compare, to: 'b' }]), n, compare);
        }
      }
    } finally {
      await client.close();
      await server.close();
      await engine.close();
    }
  }
});

test('non-commercial profiles stay hidden unless enabled and use generic slot-set paths', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'structural-ci-'));
  t.after(() => rm(dataDir, { recursive: true }));
  await fixture(dataDir);
  const executables = [undefined];
  if (process.env.NUBEREA_TEST_RUST === '1') {
    executables.push(fileURLToPath(new URL('../rust/target/release/tf-lake', import.meta.url)));
  }
  const version = 'a'.repeat(40);
  const base = { corpus: 'synthetic', version, pattern: {
    nodes: [{ id: 'p', type: 'phrase', where: { field: 'function', op: 'eq', value: 'Pred' } }, { id: 'w', type: 'word' }],
    relations: [{ from: 'p', op: 'contains', to: 'w' }],
  } };
  const count = (measure, extra = {}) => ({ ...base, ...extra, return: { mode: 'count', unit: 'p', measure,
    ...(measure === 'verses' ? { of: 'w' } : {}) } });
  for (const rustExecutable of executables) {
    const commercial = await openStructuralSearch({ dataDir, rustExecutable });
    try {
      assert.deepEqual((await commercial.describe()).corpora.map(c => c.corpus), ['hebrew', 'greek']);
      await assert.rejects(commercial.describe({ corpus: 'synthetic' }), { code: 'version_unavailable' });
      await assert.rejects(commercial.search(count('units')), { code: 'version_unavailable' });
    } finally {
      await commercial.close();
    }
    const engine = await openStructuralSearch({ dataDir, rustExecutable, nonCommercial: true });
    try {
      assert.deepEqual((await engine.describe()).corpora.map(c => [c.corpus, c.licence]),
        [['hebrew', 'CC-BY-4.0'], ['greek', 'CC-BY-4.0'], ['synthetic', 'CC-BY-NC-4.0']]);
      const described = await engine.describe({ corpus: 'synthetic' });
      assert.deepEqual(described.sections.map(s => s.type), ['book', 'chapter']);
      assert.equal(described.parent, null);
      const page = await engine.search({ ...base, return: { mode: 'bindings', unit: 'p', include_text: true } });
      assert.equal(page.licence, 'CC-BY-NC-4.0');
      assert.deepEqual(page.rows.map(r => r.nodes.w), ['1', '3']);
      assert.equal(page.rows[0].text.replace(/\s+/g, ' '), 'alpha […] beta');
      assert.deepEqual(page.rows[0].refs, ['Test 1']);
      // No certified keys: scope resolves through the slot index, by either form.
      for (const scope of [{ section: ['Test', 1] }, { book: 'Test', chapter: 1 }, { section: ['Test'], match: 'within' }]) {
        assert.equal((await engine.search(count('units', { scope }))).count, 1, JSON.stringify(scope));
      }
      assert.equal((await engine.search(count('units', { scope: { section: ['Other'] } }))).count, 0);
      for (const scope of [{ section: ['Test', '1'] }, { section: ['Test', 1, 1] }, { book: 'Test', verse: 1 }]) {
        await assert.rejects(engine.search(count('units', { scope })), { code: 'invalid_pattern' }, JSON.stringify(scope));
      }
      assert.equal((await engine.search(count('verses'))).count, 1);
      const phrases = relations => ({ corpus: 'synthetic', version, return: { mode: 'count', unit: 'a', measure: 'bindings' },
        pattern: { nodes: [{ id: 'a', type: 'phrase' }, { id: 'b', type: 'phrase' }], relations } });
      assert.equal((await engine.search(phrases([{ from: 'a', op: 'edge', name: 'mother', to: 'b' }]))).count, 1);
      assert.equal((await engine.search(phrases([{ from: 'a', op: 'contains', to: 'b' }]))).count, 1);
      await assert.rejects(engine.search(phrases([{ from: 'a', op: 'parent_of', to: 'b' }])), { code: 'invalid_pattern' });
      await assert.rejects(engine.search({ ...phrases([{ from: 'a', op: 'edge', name: 'mother', to: 'b' }]),
        pattern: { nodes: [{ id: 'a', type: 'phrase' }, { id: 'b', type: 'word' }],
          relations: [{ from: 'a', op: 'edge', name: 'mother', to: 'b' }] } }), { code: 'invalid_pattern' });
    } finally {
      await engine.close();
    }
  }
});
