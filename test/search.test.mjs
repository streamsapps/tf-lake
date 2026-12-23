import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import hebrew from '../examples/hebrew.json' with { type: 'json' };
import greek from '../examples/greek.json' with { type: 'json' };

const client = new Client({ name: 'structural-tests', version: '1' });
const transport = (...flags) => new StdioClientTransport(process.env.NUBEREA_TEST_RUST === '1' ? {
  command: fileURLToPath(new URL('../rust/target/release/tf-lake', import.meta.url)),
  args: [...flags, '--stdio'],
} : {
  command: process.execPath,
  args: [fileURLToPath(new URL('../dist/server.js', import.meta.url)), ...flags],
});
before(() => client.connect(transport()));
after(() => client.close());

async function call(args, name = 'syntax_search', via = client) {
  const result = await via.callTool({ name, arguments: args });
  assert.ok(!result.isError, result.content[0]?.text);
  return result.structuredContent;
}

test('discovers only published profiles and applicable features', async () => {
  const list = await call({}, 'syntax_describe');
  assert.deepEqual(list.corpora.map(c => c.version), [hebrew.version, greek.version]);
  const desc = await call({ corpus: 'hebrew' }, 'syntax_describe');
  assert.equal(desc.fields.morpheme.lemma, 'VARCHAR');
  assert.equal(desc.fields.word.lemma, undefined);
  const sample = await call({ corpus: 'hebrew', type: 'wg', field: 'class', limit: 5 }, 'syntax_describe');
  assert.ok(sample.values.some(row => row.feature_value === 'cl'));
});

test('parallel discovery waits for a database slot instead of rejecting the third request', async () => {
  const results = await Promise.all([
    call({ corpus: 'hebrew', type: 'wg', field: 'class', limit: 50 }, 'syntax_describe'),
    call({ corpus: 'hebrew', type: 'morpheme', field: 'pos', limit: 50 }, 'syntax_describe'),
    call({ corpus: 'hebrew', type: 'morpheme', field: 'lemma', limit: 10 }, 'syntax_describe'),
  ]);
  assert.deepEqual(results.map(r => r.field), ['class', 'pos', 'lemma']);
  assert.ok(results.every(r => r.values.length > 0));
});

test('a verb inside the PP qualifies unless a verbal predicate is explicitly required', async () => {
  const request = structuredClone(hebrew);
  request.return = { mode: 'units', unit: 'c', include_bindings: true, include_text: true };
  const verb = request.pattern.nodes.find(n => n.id === 'v');
  verb.where.all = verb.where.all.filter(f => f.field !== 'role');
  const prep = request.pattern.nodes.find(n => n.id === 'm');
  prep.where = prep.where.all.find(f => f.field === 'lemma');
  const all = await call(request);
  assert.deepEqual(all.rows.map(row => row.refs), [['1Chr 10:3'], ['Isa 2:3'], ['Mic 4:2']]);
  assert.ok(all.rows[0].evidence.pp.slots.includes(all.rows[0].nodes.v));
  assert.equal(all.rows[0].evidence.v.features.role, null);
  verb.where.all.push({ field: 'role', op: 'eq', value: 'v' });
  assert.deepEqual((await call(request)).rows.map(row => row.refs), [['Isa 2:3'], ['Mic 4:2']]);
});

test('resumes a binding page with native evidence; parenthood differs from co-membership', async () => {
  const first = await call({ ...hebrew, limit: 1 });
  assert.deepEqual(first.rows[0].nodes, { c: '660640', v: '354043', pp: '660641', m: '354045' });
  assert.deepEqual(first.rows[0].refs, ['Isa 2:3']);
  assert.equal(first.rows[0].evidence.c.features.rule, 'V-O-PP');
  assert.ok(first.rows[0].text.length > 0);
  const next = await call({ ...hebrew, cursor: first.cursor });
  assert.deepEqual(next.rows.map(row => row.refs), [['Mic 4:2']]);
  assert.equal(next.has_more, false);
  const broad = structuredClone(hebrew);
  broad.pattern.relations[1].op = 'contains';
  assert.equal((await call(broad)).returned, 7);
  assert.equal((await call({ ...broad, scope: { book: 'Job', chapter: 8, verse: 10 } })).returned, 3);
  const stale = await client.callTool({ name: 'syntax_search', arguments: { ...broad, cursor: first.cursor } });
  assert.equal(stale.isError, true);
});

test('counts complete Greek bindings, distinct units and word verses independently of page size', async () => {
  for (const [measure, expected] of [['units', 2983], ['bindings', 3127], ['verses', 2101]]) {
    const result = await call({ ...greek, limit: 1, return: {
      mode: 'count', unit: 'p', measure, ...(measure === 'verses' ? { of: 'w' } : {}),
    } });
    assert.equal(result.count, expected);
    assert.equal(result.exact, true);
  }
  const req = { ...greek, limit: 2, return: { mode: 'units', unit: 'p', include_bindings: true } };
  const first = await call(req);
  const second = await call({ ...req, cursor: first.cursor });
  assert.equal(new Set([...first.rows, ...second.rows].map(row => row.nodes.p)).size, 4);
  assert.equal(first.rows[0].binding_kind, 'witness');
});

test('does not fill a gap in PP 210697 and does not embed a node in itself', async () => {
  const group = { type: 'wg', id: 'p', where: { field: '__tf_node', op: 'eq', value: 210697 } };
  const req = {
    ...greek, return: { mode: 'bindings', unit: 'p', include_text: true },
    pattern: { ...greek.pattern, nodes: [group, { id: 'w', type: 'word' }] },
  };
  const result = await call(req);
  assert.deepEqual(result.rows.map(row => row.nodes.w), ['173', '175', '176', '177']);
  assert.ok(result.rows[0].text.includes('[…]'));
  req.pattern.nodes[1] = { ...group, id: 'w' };
  assert.equal((await call(req)).returned, 0);
});

test('passage overlap keeps a complete crossing sentence while within excludes it', async () => {
  const request = { ...greek, pattern: { nodes: [{ id: 's', type: 'sentence' }], relations: [] },
    scope: { book: 'Matt', chapter: 1, verse: 2 }, return: { mode: 'units', unit: 's' } };
  assert.deepEqual((await call(request)).rows[0].refs, ['Matt 1:2', 'Matt 1:3', 'Matt 1:4', 'Matt 1:5', 'Matt 1:6']);
  assert.equal((await call({ ...request, scope: { ...request.scope, match: 'within' } })).returned, 0);
});

test('feature alternatives preserve exact integer comparisons, presence and literal values', async () => {
  const request = structuredClone(hebrew);
  request.pattern.nodes[0].where = { any: [
    { field: 'class', op: 'in', value: ['cl', 'vp'] }, { field: 'role', op: 'missing' },
  ] };
  request.pattern.nodes[1].where.all.push({ field: '__tf_node', op: 'gt', value: 354044 });
  assert.deepEqual((await call(request)).rows.map(r => r.refs), [['Mic 4:2']]);
  request.pattern.nodes[1].where.all[2].value = "a'b";
  assert.equal((await call(request)).returned, 0);
});

test('directed typed edges and book-sized slot joins execute under the local memory cap', async () => {
  const req = { ...greek, return: { mode: 'count', unit: 'x', measure: 'bindings' },
    pattern: { nodes: [{ type: 'word', id: 'x' }, { type: 'word', id: 'y' }],
      relations: [{ from: 'x', op: 'edge', name: 'frame', to: 'y' }] } };
  assert.equal((await call(req)).count, 41765);
  req.return.measure = 'units';
  req.pattern.relations = [{ from: 'x', op: 'contains', to: 'y' }];
  for (const child of greek.pattern.nodes) {
    req.pattern.nodes = [{ type: 'book', id: 'x' }, { ...child, id: 'y' }];
    assert.equal((await call(req)).count, 27);
  }
});

test('rejects an unavailable version, bad fields, disconnected patterns and wrong edge types', async () => {
  const bad = structuredClone(hebrew);
  bad.pattern.nodes[1].type = 'word';
  const wrongEdge = structuredClone(greek);
  wrongEdge.pattern.relations[0] = { from: 'p', op: 'edge', name: 'frame', to: 'w' };
  for (const args of [bad, wrongEdge, { ...greek, version: '0'.repeat(40) },
    { ...greek, pattern: { ...greek.pattern, relations: [] } }]) {
    const response = await client.callTool({ name: 'syntax_search', arguments: args });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /invalid_pattern|unsupported_feature|version_unavailable/);
  }
});

test('Text-Fabric operators: typed errors for regex, comparisons and unanchored constraints', async () => {
  const word = (where) => ({ ...greek, pattern: { nodes: [{ id: 'w', type: 'word', where }], relations: [] },
    return: { mode: 'count', unit: 'w', measure: 'bindings' } });
  assert.equal((await call(word({ field: 'lemma', op: 'regex', value: '^ἀπο' }))).count, 948);
  assert.equal((await call(word({ all: [{ field: 'book_id', op: 'eq', value: 'Jude' },
    { field: 'verse', op: 'ne', value: 1 }] }))).count > 0, true);
  const pair = (relations, extra = {}) => ({ ...greek, ...extra,
    pattern: { nodes: [{ id: 'a', type: 'word', where: { field: 'lemma', op: 'eq', value: 'ὁ' } }, { id: 'b', type: 'word' }], relations },
    return: { mode: 'count', unit: 'a', measure: 'bindings' } });
  const agree = { from: 'a', op: 'feature', field: 'case_', compare: 'eq', to: 'b' };
  assert.ok((await call(pair([{ from: 'a', op: 'immediately_precedes', to: 'b' }, agree]))).count > 0);
  for (const [args, pattern] of [
    [word({ field: 'lemma', op: 'regex', value: '(' }), /regular expression/],
    [word({ field: 'verse', op: 'regex', value: '1' }), /text features/],
    [pair([{ from: 'a', op: 'immediately_precedes', to: 'b' }, { ...agree, to_field: 'verse' }]), /different types/],
    [pair([agree]), /Connect every variable|disconnected/],
    [pair([{ from: 'a', op: 'disjoint', to: 'b' }]), /Connect every variable|disconnected/],
  ]) {
    const result = await client.callTool({ name: 'syntax_search', arguments: args });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.code ?? JSON.parse(result.content[0].text).code, 'invalid_pattern');
    assert.match(JSON.stringify(result.structuredContent ?? result.content), pattern);
  }
});

test('disjoint and canonical order filter the structural matches instead of joining every pair', async () => {
  // As join conditions, both crossed whole scans before the containment joins and hit the search timeout.
  // Every pair of groups in a sentence is either disjoint or overlapping; of two different groups, exactly
  // one comes first in canonical order.
  const count = async (cls, op) => (await call({ ...greek, pattern: {
    nodes: [{ id: 's', type: 'sentence' }, ...['a', 'b'].map(id => ({ id, type: 'wg', where: { field: 'class', op: 'eq', value: cls } }))],
    relations: [{ from: 's', op: 'contains', to: 'a' }, { from: 's', op: 'contains', to: 'b' }, ...op ? [{ from: 'a', op, to: 'b' }] : []],
  }, return: { mode: 'count', unit: 's', measure: 'bindings' } })).count;
  assert.equal(await count('vp', 'disjoint'), 50); // gr-disjoint, as Context-Fabric counts it
  assert.equal(await count('pp', 'disjoint') + await count('pp', 'overlaps'), await count('pp'));
  assert.equal(2 * await count('pp', 'canonical_precedes'), await count('pp', 'different_node'));
});

test('Text-Fabric templates and quantifiers, with typed errors for what they cannot express', async () => {
  const { corpus, version } = greek;
  const count = (pattern, unit) => ({ corpus, version, pattern, return: { mode: 'count', unit, measure: 'bindings' } });
  const either = 'v:verse book_id=John chapter=1\n/with/\n  a:word lemma=θεός\n/or/\n  b:word lemma=λόγος\n/-/';
  assert.equal((await call(count(either, 'v'))).count, 12);
  // Unnamed atoms are _1, _2, ... in template order; pages and cursors work as for JSON patterns.
  const pages = { corpus, version, pattern: 'wg class=pp\n  word lemma=ἐν', return: { mode: 'bindings', unit: '_1' }, limit: 2 };
  const page = await call(pages);
  assert.deepEqual(Object.keys(page.rows[0].nodes).sort(), ['_1', '_2']);
  const next = await call({ ...pages, cursor: page.cursor });
  assert.notDeepEqual(next.rows[0].nodes, page.rows[0].nodes);
  // Quantifier atoms are not result variables; only the quantified atom's ID is visible inside.
  const lemma = value => ({ field: 'lemma', op: 'eq', value });
  const verse = { id: 'v', type: 'verse', where: { field: 'book_id', op: 'eq', value: 'Jude' } };
  const without = (nodes, relations) => [{ kind: 'without', pattern: { nodes, relations } }];
  const godless = without([{ id: 'w', type: 'word', where: lemma('θεός') }], [{ from: 'v', op: 'contains', to: 'w' }]);
  assert.equal((await call(count({ nodes: [{ ...verse, quantifiers: godless }], relations: [] }, 'v'))).count, 21);
  const pair = relations => count({ nodes: [{ id: 'a', type: 'word', where: lemma('ὁ') }, { id: 'b', type: 'word' }],
    relations: [{ from: 'a', op: 'immediately_precedes', to: 'b' }, ...relations] }, 'a');
  const words = Array.from({ length: 7 }, (_, i) => ({ id: `w${i}`, type: 'word' }));
  const crowd = { nodes: words, relations: words.map(w => ({ from: 'v', op: 'contains', to: w.id })) };
  for (const [args, message] of [
    [count('a:word\nb:word\na ?? b', 'a'), /Template line 3/],
    [count(Array.from({ length: 9 }, () => 'word').join('\n'), '_1'), /pattern limits/],
    [count({ nodes: [{ id: 'c', type: 'chapter' }, { ...verse, quantifiers: without([{ id: 'w', type: 'word' }],
      [{ from: 'c', op: 'contains', to: 'w' }]) }], relations: [{ from: 'c', op: 'contains', to: 'v' }] }, 'c'), /unknown variable/i],
    [count({ nodes: [{ ...verse, quantifiers: without([{ id: 'w', type: 'word' }], []) }], relations: [] }, 'v'),
      /Connect every variable|disconnected/],
    [count({ nodes: [{ ...verse, quantifiers: godless }], relations: [] }, 'w'), /unknown variable/i],
    [count({ nodes: [{ ...verse, quantifiers: [{ kind: 'with', alternatives: [crowd, crowd, crowd, crowd] }] }], relations: [] }, 'v'),
      /atoms/],
    [pair([{ from: 'a', op: 'feature', field: 'lemma', compare: 'ne', to: 'b', ignore: 'ς$' }]), /ignore/],
    [pair([{ from: 'a', op: 'feature', field: 'lemma', compare: 'eq', to: 'b', ignore: '(' }]), /regular expression/],
    [pair([{ from: 'a', op: 'edge', name: 'subjref', to: 'b', value: { op: 'eq', value: 'x' } }]), /no values/],
    [count({ nodes: [{ id: 'a', type: 'word', where: lemma('ὁ') }, { id: 'b', type: 'word' }],
      relations: [{ from: 'a', op: 'canonical_precedes', to: 'b' }] }, 'a'), /Connect every variable|disconnected/],
  ]) {
    const result = await client.callTool({ name: 'syntax_search', arguments: args });
    assert.equal(result.isError, true, JSON.stringify(args.pattern).slice(0, 80));
    assert.equal(result.structuredContent?.code ?? JSON.parse(result.content[0].text).code, 'invalid_pattern');
    assert.match(JSON.stringify(result.structuredContent ?? result.content), message);
  }
  // Nested quantifier patterns stay one $defs entry per level in the tool listing.
  const { tools } = await client.listTools();
  assert.ok(JSON.stringify(tools).length < 64 * 1024);
});
