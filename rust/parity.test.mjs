import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openLocal } from '../dist/engine.js';
import { openStructuralSearch, SearchError } from '@streamsapps/tf-lake';
import { searchSchema, describeSchema } from '../dist/contract.js';
import hebrew from '../examples/hebrew.json' with { type: 'json' };
import greek from '../examples/greek.json' with { type: 'json' };

const binary = fileURLToPath(new URL('./target/release/tf-lake', import.meta.url));
let engine;
let research;
before(async () => {
  engine = await openLocal();
  research = await openLocal(undefined, { nonCommercial: true });
});
after(() => { engine.close(); research.close(); });

test('imported Rust backend shares discovery, evidence and typed errors', async () => {
  const native = await openStructuralSearch({
    dataDir: fileURLToPath(new URL('../data/', import.meta.url)), rustExecutable: binary,
  });
  try {
    assert.deepEqual(await native.describe(), await engine.describe(describeSchema.parse({})));
    const request = { ...hebrew, limit: 1 };
    assert.deepEqual(await native.search(request), await engine.search(searchSchema.parse(request)));
    await assert.rejects(native.describe({ corpus: 'hebrew', type: 'word', field: 'lemma' }),
      error => error instanceof SearchError && error.code === 'unsupported_feature');
  } finally {
    await native.close();
  }
});

async function compare(input, describe = false, nonCommercial = false) {
  const flags = [...(nonCommercial ? ['--noncommercial'] : []), ...(describe ? ['--describe'] : [])];
  const result = JSON.parse(execFileSync(binary, [...flags, '-'], {
    input: JSON.stringify(input), encoding: 'utf8',
  }));
  const ts = nonCommercial ? research : engine;
  const expected = describe
    ? await ts.describe(describeSchema.parse(input))
    : await ts.search(searchSchema.parse(input));
  // Match the JSON wire format (an absent optional field is not serialized as undefined).
  assert.deepEqual(result, JSON.parse(JSON.stringify(expected)));
  return result;
}

test('native discovery and field frequencies match the TypeScript release', async () => {
  await compare({}, true);
  await compare({ corpus: 'hebrew' }, true);
  await compare({ corpus: 'greek', type: 'wg', field: 'class' }, true);
});

test('both engines agree on all IDs, features, text, and continuation keys', async () => {
  const query = { ...hebrew, limit: 1 };
  const first = await compare(query);
  await compare({ ...query, cursor: first.cursor });
  const scoped = { ...greek, return: { mode: 'units', unit: 'p', include_bindings: true },
    scope: { book: 'Matt', chapter: 1 }, limit: 2 };
  const page = await compare(scoped);
  await compare({ ...scoped, cursor: page.cursor });
});

test('slot set, order and typed edge operators match across engines', async () => {
  const nodes = [{ id: 'a', type: 'word', where: { field: '__tf_node', op: 'lt', value: 100 } },
    { id: 'b', type: 'word' }];
  for (const op of ['same_slots', 'same_node', 'overlaps', 'immediately_precedes', 'edge']) {
    const relations = [{ from: 'a', to: 'b', op, ...(op === 'edge' ? { name: 'frame' } : {}) }];
    if (op === 'immediately_precedes') relations.push(
      { from: 'a', to: 'b', op: 'precedes' }, { from: 'a', to: 'b', op: 'different_node' });
    await compare({ ...greek, pattern: { nodes, relations }, return: { mode: 'count', unit: 'a', measure: 'bindings' } });
  }
});

test('both engines agree on every other published corpus: sections, text nodes and evidence', async t => {
  const list = await research.describe(describeSchema.parse({}));
  const others = list.corpora.filter(c => !['hebrew', 'greek'].includes(c.corpus));
  if (!others.length) return t.skip('Only the Macula corpora are published');
  for (const { corpus, version, slotType } of others) {
    await compare({ corpus }, true, true);
    const { sections } = await research.describe(describeSchema.parse({ corpus }));
    const top = sections[0];
    const { values } = await research.describe(describeSchema.parse({ corpus, type: top.type, field: top.feature, limit: 1 }));
    const scope = { section: [values[0].feature_value], match: 'within' };
    const outer = sections.at(-1).type;
    const request = { corpus, version, scope,
      pattern: { nodes: [{ id: 'u', type: outer }, { id: 's', type: slotType }], relations: [{ from: 'u', op: 'contains', to: 's' }] },
      return: { mode: 'units', unit: 'u', include_bindings: true, include_text: true }, limit: 5 };
    const page = await compare(request, false, true);
    assert.equal(page.rows.length, 5, corpus);
    assert.ok(page.rows.every(r => r.text && r.refs.length), corpus);
    await compare({ ...request, cursor: page.cursor }, false, true);
    await compare({ ...request, return: { mode: 'count', unit: 'u', measure: 'verses', of: 's' } }, false, true);
  }
});

test('quantifiers, templates and the Text-Fabric relations agree on pages and continuation keys', async () => {
  const { conformanceCases } = await import('../bench/conformance-cases.mjs');
  // Edge patterns over a whole corpus page slowly past the first page (also before quantifiers): scope them.
  const ids = { 'gr-where-have': null, 'gr-without-nested': null, 'he-where-have-edge': null, 'gr-canonical-types': null,
    'gr-near-boundary': null, 'gr-frame-ne-either': { book: 'John' }, 'gr-feature-regex': null,
    'he-frame-either': { book: 'Ruth' }, 'gr-reference-atom': null };
  for (const [id, scope] of Object.entries(ids)) {
    const found = conformanceCases.find(c => c.id === id);
    const { template } = found;
    const request = scope ? { ...found.request, scope } : found.request;
    // Cursor hashes serialize the parsed pattern: quantifiers and new fields keep one key order.
    const page = await compare({ ...request, limit: 1 });
    assert.ok(page.cursor, id);
    await compare({ ...request, limit: 1, cursor: page.cursor });
    const unit = /^\s*([A-Za-z_]\w*):/.exec(template)?.[1] ?? '_1';
    const parsed = await compare({ ...request, pattern: template, return: { mode: 'bindings', unit }, limit: 1 });
    await compare({ ...request, pattern: template, return: { mode: 'bindings', unit }, limit: 1, cursor: parsed.cursor });
  }
});
