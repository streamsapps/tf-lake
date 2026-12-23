import assert from 'node:assert/strict';
import hebrew from '../examples/hebrew.json' with { type: 'json' };
import greek from '../examples/greek.json' with { type: 'json' };

function search(id, args, expected) {
  return {
    id, calls: [{ name: 'syntax_search', arguments: args }],
    check([data]) {
      if (args.return.mode === 'count') {
        assert.equal(data.exact, true);
        assert.equal(data.count, expected);
      } else {
        assert.equal(data.rows.length, expected);
        assert.equal(data.returned, expected);
        assert.ok(data.rows.every(row => row.refs.length && row.evidence[args.return.unit]));
        if (args.return.include_text) assert.ok(data.rows.every(row => row.text.length));
      }
    },
  };
}

const lemma = {
  ...hebrew,
  pattern: { nodes: [{ id: 'v', type: 'morpheme', where: { field: 'lemma', op: 'eq', value: 'יָרָה' } }], relations: [] },
  return: { mode: 'count', measure: 'units', unit: 'v' },
};
const groupPage = {
  ...hebrew, pattern: { nodes: [{ id: 'c', type: 'wg' }], relations: [] },
  return: { mode: 'units', unit: 'c', include_text: true },
};
const broad = structuredClone(hebrew);
broad.pattern.relations[1].op = 'contains';
const discovery = [['wg', 'class', 50], ['morpheme', 'pos', 50], ['morpheme', 'lemma', 10]];

export const cases = [
  {
    id: 'discovery-burst',
    calls: discovery.map(([type, field, limit]) => ({
      name: 'syntax_describe', arguments: { corpus: 'hebrew', type, field, limit },
    })),
    check(results) {
      assert.deepEqual(results.map(r => r.field), ['class', 'pos', 'lemma']);
      assert.ok(results.every(r => r.values.length > 0));
    },
  },
  search('he-lemma', lemma, 75),
  search('he-lemma-book', { ...lemma, scope: { book: 'Isa' } }, 5),
  search('he-node', {
    ...groupPage, pattern: { nodes: [{ id: 'c', type: 'wg', where: { field: '__tf_node', op: 'eq', value: 660640 } }], relations: [] },
  }, 1),
  search('he-verse', { ...groupPage, scope: { book: 'Isa', chapter: 2, verse: 3 } }, 25),
  search('he-parent-count', { ...hebrew, return: { mode: 'count', measure: 'bindings', unit: 'c' } }, 2),
  search('he-parent-page', hebrew, 2),
  search('he-contains-page', broad, 7),
  search('gr-verses', greek, 2101),
  search('gr-page-50', { ...greek, return: { mode: 'bindings', unit: 'p', include_text: true }, limit: 50 }, 50),
  search('gr-frame', {
    ...greek, pattern: {
      nodes: [{ id: 'x', type: 'word' }, { id: 'y', type: 'word' }],
      relations: [{ from: 'x', op: 'edge', name: 'frame', to: 'y' }],
    }, return: { mode: 'count', unit: 'x', measure: 'bindings' },
  }, 41765),
];
