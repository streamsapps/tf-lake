import { cases } from './cases.mjs';

function paired(id, base, expected, template, pattern) {
  const original = cases.find(c => c.id === base).calls[0].arguments;
  const nodes = pattern ?? original.pattern;
  return { id, template, expected, request: {
    corpus: original.corpus, version: original.version, scope: original.scope, pattern: nodes,
    return: { mode: 'bindings', unit: nodes.nodes[0].id },
  } };
}

const clause = `c:wg class=cl
  morpheme pos=verb role=v lemma=יָרָה
pp:wg class=pp
  morpheme pos=preposition lemma=מִן`;
const anyVerb = structuredClone(cases.find(c => c.id === 'he-parent-page').calls[0].arguments.pattern);
anyVerb.nodes[1].where.all = anyVerb.nodes[1].where.all.filter(f => f.field !== 'role');
const eq = (field, value) => ({ field, op: 'eq', value });

export const pairedCases = [
  paired('he-lemma', 'he-lemma', 75, 'morpheme lemma=יָרָה'),
  paired('he-lemma-book', 'he-lemma-book', 5, 'morpheme lemma=יָרָה book_id=Isa'),
  paired('he-verse', 'he-verse', 25, 'verse book_id=Isa chapter=2 verse=3\n&& wg', {
    nodes: [
      { id: 'v', type: 'verse', where: { all: [eq('book_id', 'Isa'), eq('chapter', 2), eq('verse', 3)] } },
      { id: 'g', type: 'wg' },
    ], relations: [{ from: 'v', op: 'overlaps', to: 'g' }],
  }),
  paired('he-parent', 'he-parent-page', 2, `${clause}\nc -wg_wg> pp`),
  paired('he-any-verb', 'he-parent-page', 3, `${clause.replace(' role=v', '')}\nc -wg_wg> pp`, anyVerb),
  paired('he-contains', 'he-contains-page', 7, `${clause}\nc [[ pp`),
  paired('gr-pp', 'gr-page-50', 3127, 'wg class=pp\n  word lemma=ἐν'),
  paired('gr-clause', 'gr-page-50', 3812, 'wg class=cl\n  word lemma=δέ', {
    nodes: [{ id: 'c', type: 'wg', where: eq('class', 'cl') }, { id: 'w', type: 'word', where: eq('lemma', 'δέ') }],
    relations: [{ from: 'c', op: 'contains', to: 'w' }],
  }),
  paired('gr-frame', 'gr-frame', 41765, 'a:word\nb:word\na -frame> b'),
];
