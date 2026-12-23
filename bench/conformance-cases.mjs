// Differential conformance cases: each Text-Fabric template must yield exactly the same
// multiset of node tuples (variable order = atom order) as the JSON pattern, and as the template
// itself through the engines' template front end.
// Unlike paired-cases.mjs these are untimed and cover every operator and filter we claim.
import { readdirSync, readFileSync } from 'node:fs';

// Pinned versions come from the per-corpus override files that setup.mjs publishes.
const profiles = new URL('../graph/profiles/', import.meta.url);
const versions = Object.fromEntries(readdirSync(profiles).filter(f => f.endsWith('.json')).map(f => {
  const { profile, version } = JSON.parse(readFileSync(new URL(f, profiles), 'utf8'));
  return [profile, version];
}));
const eq = (field, value) => ({ field, op: 'eq', value });
const ne = (field, value) => ({ field, op: 'ne', value });
const any = (field, value) => ({ field, op: 'in', value });
const feature = (from, field, compare, to) => ({ from, op: 'feature', field, compare, to });
const all = (...f) => ({ all: f });
const n = (id, type, where) => (where ? { id, type, where } : { id, type });
const r = (from, op, to, name) => (name ? { from, op, to, name } : { from, op, to });

const q = (id, type, where, quantifiers) => ({ id, type, ...(where ? { where } : {}), ...(quantifiers ? { quantifiers } : {}) });
const rel = (from, op, to, extra) => ({ from, op, to, ...extra });
const edge = (from, name, to, extra) => ({ from, op: 'edge', to, name, ...extra });
const compare = (from, field, compare, to, extra) => ({ from, op: 'feature', field, compare, to, ...extra });
const pat = (nodes, relations = []) => ({ nodes, relations });
const without = (nodes, relations) => ({ kind: 'without', pattern: pat(nodes, relations) });
const where = (pattern, have) => ({ kind: 'where', pattern, have });
const withAny = (...alternatives) => ({ kind: 'with', alternatives });

function c(id, corpus, feature, template, nodes, relations = []) {
  return {
    id, corpus, feature, template,
    request: {
      corpus, version: versions[corpus], pattern: { nodes, relations },
      return: { mode: 'bindings', unit: nodes[0].id },
    },
  };
}

export const conformanceCases = [
  // Feature conditions
  c('gr-eq', 'greek', 'eq', 'word lemma=λόγος', [n('w', 'word', eq('lemma', 'λόγος'))]),
  c('gr-in', 'greek', 'in (a|b)', 'word lemma=ἐν|εἰς',
    [n('w', 'word', { field: 'lemma', op: 'in', value: ['ἐν', 'εἰς'] })]),
  c('gr-and', 'greek', 'all', 'word lemma=λόγος case_=genitive',
    [n('w', 'word', all(eq('lemma', 'λόγος'), eq('case_', 'genitive')))]),
  c('gr-lt', 'greek', 'lt', 'verse book_id=John chapter<3',
    [n('v', 'verse', all(eq('book_id', 'John'), { field: 'chapter', op: 'lt', value: 3 }))]),
  c('gr-gt', 'greek', 'gt', 'word book_id=Jude token_in_verse>20',
    [n('w', 'word', all(eq('book_id', 'Jude'), { field: 'token_in_verse', op: 'gt', value: 20 }))]),
  c('gr-exists', 'greek', 'exists', 'wg class=np role',
    [n('g', 'wg', all(eq('class', 'np'), { field: 'role', op: 'exists' }))]),
  c('gr-missing', 'greek', 'missing', 'wg class=np role#',
    [n('g', 'wg', all(eq('class', 'np'), { field: 'role', op: 'missing' }))]),
  c('gr-ne', 'greek', 'ne (#v, includes missing)', 'wg class=np role#s',
    [n('g', 'wg', all(eq('class', 'np'), { field: 'role', op: 'ne', value: 's' }))]),
  c('gr-ne-int', 'greek', 'ne (integer)', 'verse book_id=Jude verse#1',
    [n('v', 'verse', all(eq('book_id', 'Jude'), { field: 'verse', op: 'ne', value: 1 }))]),
  c('gr-regex', 'greek', 'regex (~)', 'word lemma~^ἀπο',
    [n('w', 'word', { field: 'lemma', op: 'regex', value: '^ἀπο' })]),
  c('he-regex', 'hebrew', 'regex (~, classes)', 'morpheme pos=verb morph~^V[a-z]p[0-9]',
    [n('m', 'morpheme', all(eq('pos', 'verb'), { field: 'morph', op: 'regex', value: '^V[a-z]p[0-9]' }))]),
  c('he-in-stem', 'hebrew', 'in (a|b)', 'morpheme pos=verb stem=hithpael|hophal',
    [n('m', 'morpheme', all(eq('pos', 'verb'), { field: 'stem', op: 'in', value: ['hithpael', 'hophal'] }))]),

  // Embedding ([[ / indentation) across type pairs
  c('gr-pp-word', 'greek', 'contains wg>slot', 'p:wg class=pp\n  w:word lemma=ἐν',
    [n('p', 'wg', eq('class', 'pp')), n('w', 'word', eq('lemma', 'ἐν'))], [r('p', 'contains', 'w')]),
  c('gr-verse-word', 'greek', 'contains verse>slot', 'v:verse book_id=Phlm\n  w:word case_=vocative',
    [n('v', 'verse', eq('book_id', 'Phlm')), n('w', 'word', eq('case_', 'vocative'))], [r('v', 'contains', 'w')]),
  c('gr-sentence-wg', 'greek', 'contains sentence>wg', 's:sentence\n  g:wg class=vp',
    [n('s', 'sentence'), n('g', 'wg', eq('class', 'vp'))], [r('s', 'contains', 'g')]),
  // TF documents `[[` as never holding between the same node. Context-Fabric 0.6.0 deviates: without
  // `a # b` it also returns every (n, n) self pair (138,590 = 94,755 + 43,835 clauses). We follow TF.
  c('gr-wg-wg-same-class', 'greek', 'contains same type (TF: never self)', 'a:wg class=cl\n  b:wg class=cl\na # b',
    [n('a', 'wg', eq('class', 'cl')), n('b', 'wg', eq('class', 'cl'))], [r('a', 'contains', 'b')]),
  c('gr-three-level', 'greek', 'nested contains', 's:sentence\n  c:wg class=cl\n    p:wg class=pp\n      w:word lemma=διά',
    [n('s', 'sentence'), n('c', 'wg', eq('class', 'cl')), n('p', 'wg', eq('class', 'pp')), n('w', 'word', eq('lemma', 'διά'))],
    [r('s', 'contains', 'c'), r('c', 'contains', 'p'), r('p', 'contains', 'w')]),
  c('he-word-morpheme', 'hebrew', 'contains word>slot', 'w:word\n  m:morpheme pos=verb lemma=יָרָה',
    [n('w', 'word'), n('m', 'morpheme', all(eq('pos', 'verb'), eq('lemma', 'יָרָה')))], [r('w', 'contains', 'm')]),
  c('he-chapter-wg', 'hebrew', 'contains chapter>wg', 'h:chapter book_id=Ruth chapter=1\n  g:wg class=pp',
    [n('h', 'chapter', all(eq('book_id', 'Ruth'), eq('chapter', 1))), n('g', 'wg', eq('class', 'pp'))], [r('h', 'contains', 'g')]),

  // Slot relations
  c('he-same-slots', 'hebrew', 'same_slots (==) + edge', 'a:wg\nb:wg\na -wg_wg> b\na == b',
    [n('a', 'wg'), n('b', 'wg')], [r('a', 'parent_of', 'b'), r('a', 'same_slots', 'b')]),
  c('he-twins-embed', 'hebrew', 'contains between distinct same-span nodes', 'a:wg\n  b:wg\na # b\na == b',
    [n('a', 'wg'), n('b', 'wg')],
    [r('a', 'contains', 'b'), r('a', 'different_node', 'b'), r('a', 'same_slots', 'b')]),
  c('gr-overlaps', 'greek', 'overlaps (&&)', 'v:verse book_id=Rom chapter=8 verse=28\ng:wg class=cl\nv && g',
    [n('v', 'verse', all(eq('book_id', 'Rom'), eq('chapter', 8), eq('verse', 28))), n('g', 'wg', eq('class', 'cl'))],
    [r('v', 'overlaps', 'g')]),
  c('gr-adjacent', 'greek', 'immediately_precedes (<:)', 'a:word lemma=ἐν\nb:word lemma=ὁ\na <: b',
    [n('a', 'word', eq('lemma', 'ἐν')), n('b', 'word', eq('lemma', 'ὁ'))], [r('a', 'immediately_precedes', 'b')]),
  c('gr-before', 'greek', 'precedes (<<)', 's:sentence\n  a:word lemma=Ἰησοῦς\n  b:word lemma=λέγω\na << b',
    [n('s', 'sentence'), n('a', 'word', eq('lemma', 'Ἰησοῦς')), n('b', 'word', eq('lemma', 'λέγω'))],
    [r('s', 'contains', 'a'), r('s', 'contains', 'b'), r('a', 'precedes', 'b')]),
  c('gr-different', 'greek', 'different_node (#)', 'p:wg class=pp\n  a:word lemma=ἐν\n  b:word case_=dative\na # b',
    [n('p', 'wg', eq('class', 'pp')), n('a', 'word', eq('lemma', 'ἐν')), n('b', 'word', eq('case_', 'dative'))],
    [r('p', 'contains', 'a'), r('p', 'contains', 'b'), r('a', 'different_node', 'b')]),
  c('gr-same-node', 'greek', 'same_node (=)', 'a:word lemma=λόγος\nb:word case_=genitive\na = b',
    [n('a', 'word', eq('lemma', 'λόγος')), n('b', 'word', eq('case_', 'genitive'))], [r('a', 'same_node', 'b')]),

  c('gr-disjoint', 'greek', 'disjoint (||)', 's:sentence\n  a:wg class=vp\n  b:wg class=vp\na || b',
    [n('s', 'sentence'), n('a', 'wg', eq('class', 'vp')), n('b', 'wg', eq('class', 'vp'))],
    [r('s', 'contains', 'a'), r('s', 'contains', 'b'), r('a', 'disjoint', 'b')]),
  c('gr-different-slots', 'greek', 'different_slots (##)', 'a:wg class=np\nb:wg class=np\na -wg_wg> b\na ## b',
    [n('a', 'wg', eq('class', 'np')), n('b', 'wg', eq('class', 'np'))], [r('a', 'parent_of', 'b'), r('a', 'different_slots', 'b')]),
  c('gr-same-first', 'greek', 'same_first_slot (=:)', 'a:wg class=cl\nb:wg class=pp\na -wg_wg> b\na =: b',
    [n('a', 'wg', eq('class', 'cl')), n('b', 'wg', eq('class', 'pp'))], [r('a', 'parent_of', 'b'), r('a', 'same_first_slot', 'b')]),
  c('gr-same-last', 'greek', 'same_last_slot (:=)', 'a:wg class=cl\nb:wg class=pp\na -wg_wg> b\na := b',
    [n('a', 'wg', eq('class', 'cl')), n('b', 'wg', eq('class', 'pp'))], [r('a', 'parent_of', 'b'), r('a', 'same_last_slot', 'b')]),
  c('gr-same-boundary', 'greek', 'same_boundary (::)', 'a:wg class=cl\nb:wg class=np\na -wg_wg> b\na :: b',
    [n('a', 'wg', eq('class', 'cl')), n('b', 'wg', eq('class', 'np'))], [r('a', 'parent_of', 'b'), r('a', 'same_boundary', 'b')]),
  c('gr-same-first-only', 'greek', 'same_first_slot as sole link', 'a:verse book_id=Jude\nb:wg class=cl\na =: b',
    [n('a', 'verse', eq('book_id', 'Jude')), n('b', 'wg', eq('class', 'cl'))], [r('a', 'same_first_slot', 'b')]),

  // Feature comparisons between atoms
  c('gr-agree', 'greek', 'feature eq (.f=f.)', 'p:wg class=np\n  a:word lemma=ὁ\n  b:word\na <: b\na .case_=case_. b',
    [n('p', 'wg', eq('class', 'np')), n('a', 'word', eq('lemma', 'ὁ')), n('b', 'word')],
    [r('p', 'contains', 'a'), r('p', 'contains', 'b'), r('a', 'immediately_precedes', 'b'),
      { from: 'a', op: 'feature', field: 'case_', compare: 'eq', to: 'b' }]),
  // TF documents `.f#g.` as holding when either value is missing (two missing values are unequal).
  // Context-Fabric 0.6.0 deviates and requires both values: 329 tuples here, 1,831 without the `case_`
  // conditions, which the DuckLake engines return. We follow TF; with both values required all agree.
  c('gr-disagree', 'greek', 'feature ne (.f#f.)', 'p:wg class=np\n  a:word lemma=ὁ case_\n  b:word case_\na <: b\na .case_#case_. b',
    [n('p', 'wg', eq('class', 'np')), n('a', 'word', all(eq('lemma', 'ὁ'), { field: 'case_', op: 'exists' })),
      n('b', 'word', { field: 'case_', op: 'exists' })],
    [r('p', 'contains', 'a'), r('p', 'contains', 'b'), r('a', 'immediately_precedes', 'b'),
      { from: 'a', op: 'feature', field: 'case_', compare: 'ne', to: 'b' }]),
  c('gr-feature-lt', 'greek', 'feature lt (integers)', 'a:word lemma=δίδωμι\nb:word\na -frame> b\na .token_in_verse<token_in_verse. b',
    [n('a', 'word', eq('lemma', 'δίδωμι')), n('b', 'word')],
    [r('a', 'edge', 'b', 'frame'), { from: 'a', op: 'feature', field: 'token_in_verse', compare: 'lt', to: 'b' }]),
  c('gr-feature-cross', 'greek', 'feature eq across fields', 'a:word\nb:word\na <: b\na .lemma=normalized. b',
    [n('a', 'word'), n('b', 'word')],
    [r('a', 'immediately_precedes', 'b'), { from: 'a', op: 'feature', field: 'lemma', to_field: 'normalized', compare: 'eq', to: 'b' }]),
  // As gr-disagree: 6,206 tuples with both values required, 30,436 under TF without them.
  c('he-subj-number', 'hebrew', 'feature ne over edge', 'v:morpheme pos=verb number\ns:morpheme number\nv -subjref> s\nv .number#number. s',
    [n('v', 'morpheme', all(eq('pos', 'verb'), { field: 'number', op: 'exists' })), n('s', 'morpheme', { field: 'number', op: 'exists' })],
    [r('v', 'edge', 's', 'subjref'), { from: 'v', op: 'feature', field: 'number', compare: 'ne', to: 's' }]),

  // Edges
  c('gr-parent', 'greek', 'parent_of (wg_wg)', 'a:wg class=cl\nb:wg class=pp\na -wg_wg> b',
    [n('a', 'wg', eq('class', 'cl')), n('b', 'wg', eq('class', 'pp'))], [r('a', 'parent_of', 'b')]),
  c('gr-subjref', 'greek', 'edge (link)', 'a:word\nb:word\na -subjref> b',
    [n('a', 'word'), n('b', 'word')], [r('a', 'edge', 'b', 'subjref')]),
  c('gr-referent', 'greek', 'edge (link)', 'a:word lemma=αὐτός\nb:word\na -referent> b',
    [n('a', 'word', eq('lemma', 'αὐτός')), n('b', 'word')], [r('a', 'edge', 'b', 'referent')]),
  c('gr-frame', 'greek', 'edge (valued)', 'a:word lemma=δίδωμι\nb:word\na -frame> b',
    [n('a', 'word', eq('lemma', 'δίδωμι')), n('b', 'word')], [r('a', 'edge', 'b', 'frame')]),
  c('he-participant', 'hebrew', 'edge (link)', 'a:morpheme pos=pronoun\nb:morpheme\na -participantref> b',
    [n('a', 'morpheme', eq('pos', 'pronoun')), n('b', 'morpheme')], [r('a', 'edge', 'b', 'participantref')]),

  // Quantifiers: sub-patterns on their atom; their atoms never appear in the tuples.
  c('gr-without-embedded', 'greek', '/without/ (embedded atom)',
    'v:verse book_id=Jude\n/without/\n  w:word lemma=θεός\n/-/',
    [q('v', 'verse', eq('book_id', 'Jude'), [without([q('w', 'word', eq('lemma', 'θεός'))], [rel('v', 'contains', 'w')])])]),
  c('gr-without-sibling', 'greek', '/without/ (.. in relations)',
    'a:word lemma=ὁ\n/without/\nn:word\n.. <: n\n.. .case_=case_. n\n/-/',
    [q('a', 'word', eq('lemma', 'ὁ'), [without([q('n', 'word')], [rel('a', 'immediately_precedes', 'n'), compare('a', 'case_', 'eq', 'n')])])]),
  c('gr-without-nested', 'greek', '/without/ inside /without/',
    'c:wg class=cl\n/without/\n  p:wg class=pp\n  /without/\n    w:word lemma=ἐν\n  /-/\n/-/',
    [q('c', 'wg', eq('class', 'cl'), [without(
      [q('p', 'wg', eq('class', 'pp'), [without([q('w', 'word', eq('lemma', 'ἐν'))], [rel('p', 'contains', 'w')])])],
      [rel('c', 'contains', 'p')])])]),
  c('gr-without-disjoint', 'greek', '/without/ (|| applied after the sub-pattern joins)',
    's:sentence\n/without/\n  a:wg class=vp\n  b:wg class=vp\n  a || b\n/-/',
    [q('s', 'sentence', undefined, [without(
      [q('a', 'wg', eq('class', 'vp')), q('b', 'wg', eq('class', 'vp'))],
      [rel('s', 'contains', 'a'), rel('s', 'contains', 'b'), rel('a', 'disjoint', 'b')])])]),
  c('gr-where-have', 'greek', '/where/ /have/',
    'p:wg class=np\n/where/\n  a:word lemma=ὁ\n/have/\n  b:word\n  a <: b\n  a .case_=case_. b\n/-/',
    [q('p', 'wg', eq('class', 'np'), [where(
      pat([q('a', 'word', eq('lemma', 'ὁ'))], [rel('p', 'contains', 'a')]),
      pat([q('b', 'word')], [rel('p', 'contains', 'b'), rel('a', 'immediately_precedes', 'b'), compare('a', 'case_', 'eq', 'b')]))])]),
  c('gr-where-have-nested', 'greek', '/have/ atom nested in a /where/ atom',
    'v:verse book_id=Jude\n/where/\n  c:wg class=cl\n/have/\n    w:word lemma=θεός\n/-/',
    [q('v', 'verse', eq('book_id', 'Jude'), [where(
      pat([q('c', 'wg', eq('class', 'cl'))], [rel('v', 'contains', 'c')]),
      pat([q('w', 'word', eq('lemma', 'θεός'))], [rel('c', 'contains', 'w')]))])]),
  c('gr-where-have-relation', 'greek', '/have/ with only a relation',
    'p:wg class=np\n/where/\n  a:word lemma=ὁ\n  b:word\n  a <: b\n/have/\n  a .case_=case_. b\n/-/',
    [q('p', 'wg', eq('class', 'np'), [where(
      pat([q('a', 'word', eq('lemma', 'ὁ')), q('b', 'word')],
        [rel('p', 'contains', 'a'), rel('p', 'contains', 'b'), rel('a', 'immediately_precedes', 'b')]),
      pat([], [compare('a', 'case_', 'eq', 'b')]))])]),
  c('gr-with-or', 'greek', '/with/ /or/',
    'v:verse book_id=John chapter=1\n/with/\n  a:word lemma=θεός\n/or/\n  b:word lemma=λόγος\n/-/',
    [q('v', 'verse', all(eq('book_id', 'John'), eq('chapter', 1)), [withAny(
      pat([q('a', 'word', eq('lemma', 'θεός'))], [rel('v', 'contains', 'a')]),
      pat([q('b', 'word', eq('lemma', 'λόγος'))], [rel('v', 'contains', 'b')]))])]),
  c('gr-quantified-inner-atom', 'greek', '/without/ on an embedded atom',
    'p:wg class=pp\n  w:word lemma=εἰς\n  /without/\n  n:word case_=accusative\n  .. <: n\n  /-/',
    [q('p', 'wg', eq('class', 'pp')),
      q('w', 'word', eq('lemma', 'εἰς'), [without([q('n', 'word', eq('case_', 'accusative'))], [rel('w', 'immediately_precedes', 'n')])])],
    [rel('p', 'contains', 'w')]),
  c('he-without', 'hebrew', '/without/ (Hebrew)',
    'c:wg class=cl book_id=Ruth\n/without/\n  m:morpheme pos=verb\n/-/',
    [q('c', 'wg', all(eq('class', 'cl'), eq('book_id', 'Ruth')), [without([q('m', 'morpheme', eq('pos', 'verb'))], [rel('c', 'contains', 'm')])])]),
  c('he-where-have-edge', 'hebrew', '/where/ /have/ over an edge',
    'v:verse book_id=Ruth\n/where/\n  m:morpheme pos=verb\n/have/\n  s:morpheme\n  m -subjref> s\n/-/',
    [q('v', 'verse', eq('book_id', 'Ruth'), [where(
      pat([q('m', 'morpheme', eq('pos', 'verb'))], [rel('v', 'contains', 'm')]),
      pat([q('s', 'morpheme')], [rel('v', 'contains', 's'), edge('m', 'subjref', 's')]))])]),
  c('he-with-or', 'hebrew', '/with/ /or/ (Hebrew)',
    'w:word\n/with/\n  a:morpheme pos=verb\n/or/\n  b:morpheme pos=noun stem\n/-/',
    [q('w', 'word', undefined, [withAny(
      pat([q('a', 'morpheme', eq('pos', 'verb'))], [rel('w', 'contains', 'a')]),
      pat([q('b', 'morpheme', all(eq('pos', 'noun'), { field: 'stem', op: 'exists' }))], [rel('w', 'contains', 'b')]))])]),

  // Canonical order: slots compared as sequences (an embedder before what it embeds), then types by
  // descending mean slot count, then node number.
  c('gr-canonical-before', 'greek', 'canonical_precedes (<)',
    'c:wg class=cl\n  a:wg class=np\n  b:wg class=vp\na < b',
    [q('c', 'wg', eq('class', 'cl')), q('a', 'wg', eq('class', 'np')), q('b', 'wg', eq('class', 'vp'))],
    [rel('c', 'contains', 'a'), rel('c', 'contains', 'b'), rel('a', 'canonical_precedes', 'b')]),
  c('gr-canonical-after', 'greek', 'canonical_precedes swapped (>)',
    'c:wg class=cl\n  a:wg class=np\n  b:wg class=vp\na > b',
    [q('c', 'wg', eq('class', 'cl')), q('a', 'wg', eq('class', 'np')), q('b', 'wg', eq('class', 'vp'))],
    [rel('c', 'contains', 'a'), rel('c', 'contains', 'b'), rel('b', 'canonical_precedes', 'a')]),
  c('gr-canonical-sentence', 'greek', 'canonical_precedes applied after the containment joins',
    's:sentence\n  a:wg class=pp\n  b:wg class=pp\na < b',
    [q('s', 'sentence'), q('a', 'wg', eq('class', 'pp')), q('b', 'wg', eq('class', 'pp'))],
    [rel('s', 'contains', 'a'), rel('s', 'contains', 'b'), rel('a', 'canonical_precedes', 'b')]),
  c('gr-canonical-prefix', 'greek', 'canonical order on a shared first slot',
    'c:sentence\n  a:wg\n  b:wg\na =: b\na < b',
    [q('c', 'sentence'), q('a', 'wg'), q('b', 'wg')],
    [rel('c', 'contains', 'a'), rel('c', 'contains', 'b'), rel('a', 'same_first_slot', 'b'), rel('a', 'canonical_precedes', 'b')]),
  c('gr-canonical-types', 'greek', 'canonical order of types on equal slots',
    's:sentence\nw:wg\ns == w\ns < w',
    [q('s', 'sentence'), q('w', 'wg')], [rel('s', 'same_slots', 'w'), rel('s', 'canonical_precedes', 'w')]),
  c('he-canonical-tie', 'hebrew', 'canonical order, equal mean slot counts',
    'v:verse book_id=Ruth\ns:sentence\nv == s\nv > s',
    [q('v', 'verse', eq('book_id', 'Ruth')), q('s', 'sentence')], [rel('v', 'same_slots', 's'), rel('s', 'canonical_precedes', 'v')]),
  c('he-canonical-twins', 'hebrew', 'canonical order of one type on equal slots',
    'a:wg\nb:wg\na -wg_wg> b\na == b\na < b',
    [q('a', 'wg'), q('b', 'wg')], [edge('a', 'wg_wg', 'b'), rel('a', 'same_slots', 'b'), rel('a', 'canonical_precedes', 'b')]),
  c('he-canonical-word', 'hebrew', 'canonical order word before morpheme',
    'w:word\nm:morpheme pos=verb\nw == m\nw < m',
    [q('w', 'word'), q('m', 'morpheme', eq('pos', 'verb'))], [rel('w', 'same_slots', 'm'), rel('w', 'canonical_precedes', 'm')]),

  // Proximity: at most k slots apart.
  c('gr-near-first', 'greek', 'same_first_slot distance (=k:)', 'a:wg class=pp\nb:wg class=np\na =1: b',
    [q('a', 'wg', eq('class', 'pp')), q('b', 'wg', eq('class', 'np'))], [rel('a', 'same_first_slot', 'b', { distance: 1 })]),
  c('gr-near-last', 'greek', 'same_last_slot distance (:k=)', 'a:wg class=pp\nb:wg class=np\na :1= b',
    [q('a', 'wg', eq('class', 'pp')), q('b', 'wg', eq('class', 'np'))], [rel('a', 'same_last_slot', 'b', { distance: 1 })]),
  c('gr-near-boundary', 'greek', 'same_boundary distance (:k:)', 'a:wg class=pp\nb:wg class=np\na :1: b',
    [q('a', 'wg', eq('class', 'pp')), q('b', 'wg', eq('class', 'np'))], [rel('a', 'same_boundary', 'b', { distance: 1 })]),
  c('gr-near-before', 'greek', 'immediately_precedes distance (<k:)', 'a:word lemma=ἐν\nb:word lemma=ὁ\na <2: b',
    [q('a', 'word', eq('lemma', 'ἐν')), q('b', 'word', eq('lemma', 'ὁ'))], [rel('a', 'immediately_precedes', 'b', { distance: 2 })]),
  c('gr-near-after', 'greek', 'immediately_precedes distance swapped (:k>)', 'a:word lemma=ἐν\nb:word lemma=ὁ\na :2> b',
    [q('a', 'word', eq('lemma', 'ἐν')), q('b', 'word', eq('lemma', 'ὁ'))], [rel('b', 'immediately_precedes', 'a', { distance: 2 })]),
  c('gr-near-groups', 'greek', 'immediately_precedes distance on groups', 'a:wg class=cl\nb:wg class=np\na <3: b',
    [q('a', 'wg', eq('class', 'cl')), q('b', 'wg', eq('class', 'np'))], [rel('a', 'immediately_precedes', 'b', { distance: 3 })]),
  c('he-near-boundary', 'hebrew', 'same_boundary distance (Hebrew)', 'a:morpheme pos=noun\nb:morpheme pos=adjective\na :1: b',
    [q('a', 'morpheme', eq('pos', 'noun')), q('b', 'morpheme', eq('pos', 'adjective'))], [rel('a', 'same_boundary', 'b', { distance: 1 })]),

  // Edges in either direction and with value conditions.
  c('gr-edge-either', 'greek', 'edge either direction (<e>)', 'a:word\nb:word\na <subjref> b',
    [q('a', 'word'), q('b', 'word')], [edge('a', 'subjref', 'b', { direction: 'either' })]),
  c('gr-frame-eq', 'greek', 'edge value eq (-e=v>)', 'a:word lemma=δίδωμι\nb:word\na -frame=A1> b',
    [q('a', 'word', eq('lemma', 'δίδωμι')), q('b', 'word')], [edge('a', 'frame', 'b', { value: { op: 'eq', value: 'A1' } })]),
  c('gr-frame-in-back', 'greek', 'edge value in, backward (<e=a|b-)', 'a:word lemma=θεός\nb:word\na <frame=A0|A1- b',
    [q('a', 'word', eq('lemma', 'θεός')), q('b', 'word')], [edge('b', 'frame', 'a', { value: { op: 'in', value: ['A0', 'A1'] } })]),
  c('gr-frame-ne-either', 'greek', 'edge value ne, either direction (<e#v>)', 'a:word lemma=λέγω\nb:word\na <frame#A0> b',
    [q('a', 'word', eq('lemma', 'λέγω')), q('b', 'word')], [edge('a', 'frame', 'b', { direction: 'either', value: { op: 'ne', value: 'A0' } })]),
  c('gr-frame-regex', 'greek', 'edge value regex (-e~re>)', 'a:word\nb:word lemma=Ἰησοῦς\na -frame~^A[12]$> b',
    [q('a', 'word'), q('b', 'word', eq('lemma', 'Ἰησοῦς'))], [edge('a', 'frame', 'b', { value: { op: 'regex', value: '^A[12]$' } })]),
  c('gr-parent-either', 'greek', 'wg_wg either direction', 'a:wg class=cl\nb:wg class=pp\na <wg_wg> b',
    [q('a', 'wg', eq('class', 'cl')), q('b', 'wg', eq('class', 'pp'))], [edge('a', 'wg_wg', 'b', { direction: 'either' })]),
  c('he-frame-either', 'hebrew', 'edge value in, either direction (Hebrew)', 'a:morpheme pos=verb\nb:morpheme\na <frame=AA|A1> b',
    [q('a', 'morpheme', eq('pos', 'verb')), q('b', 'morpheme')],
    [edge('a', 'frame', 'b', { direction: 'either', value: { op: 'in', value: ['AA', 'A1'] } })]),

  // Regex feature comparison: equal after removing what the regex matches from both values.
  c('gr-feature-regex', 'greek', 'feature eq modulo regex (.f~re~g.)', 'a:word\nb:word\na <: b\na .lemma~[ςν]$~normalized. b',
    [q('a', 'word'), q('b', 'word')],
    [rel('a', 'immediately_precedes', 'b'), compare('a', 'lemma', 'eq', 'b', { to_field: 'normalized', ignore: '[ςν]$' })]),
  c('he-feature-regex', 'hebrew', 'feature eq modulo regex (Hebrew)',
    'a:morpheme pos=verb\nb:morpheme pos=verb\na <: b\na .morph~[0-9]~morph. b',
    [q('a', 'morpheme', eq('pos', 'verb')), q('b', 'morpheme', eq('pos', 'verb'))],
    [rel('a', 'immediately_precedes', 'b'), compare('a', 'morph', 'eq', 'b', { ignore: '[0-9]' })]),
  // As gr-disagree (TF semantics for a missing value): 269 tuples, 2,354 without `case_` on b under TF.
  c('gr-disagree-present', 'greek', 'feature ne with both values present',
    'a:word lemma=ὁ\nb:word case_\na <: b\na .case_#case_. b',
    [q('a', 'word', eq('lemma', 'ὁ')), q('b', 'word', { field: 'case_', op: 'exists' })],
    [rel('a', 'immediately_precedes', 'b'), compare('a', 'case_', 'ne', 'b')]),

  // Template-only syntax: relation atoms, reference atoms, feature lines and lone relations.
  c('gr-relation-atom', 'greek', 'relation atom after a sibling',
    'v:verse book_id=Jude\n  a:wg class=pp\n    w:word lemma=ἐν\n  <: b:word',
    [q('v', 'verse', eq('book_id', 'Jude')), q('a', 'wg', eq('class', 'pp')), q('w', 'word', eq('lemma', 'ἐν')), q('b', 'word')],
    [rel('v', 'contains', 'a'), rel('a', 'contains', 'w'), rel('v', 'contains', 'b'), rel('a', 'immediately_precedes', 'b')]),
  c('gr-reference-atom', 'greek', 'reference atom (same node, more features)',
    'a:word lemma=ἐν\nb:word\na <: b\nb case_=dative',
    [q('a', 'word', eq('lemma', 'ἐν')), q('b', 'word'), q('d', 'word', eq('case_', 'dative'))],
    [rel('a', 'immediately_precedes', 'b'), rel('b', 'same_node', 'd')]),
  c('gr-feature-line', 'greek', 'feature line below an atom', 'p:wg class=pp\n  w:word\n    lemma=ἐν',
    [q('p', 'wg', eq('class', 'pp')), q('w', 'word', eq('lemma', 'ἐν'))], [rel('p', 'contains', 'w')]),
  c('gr-lone-relation', 'greek', 'lone relation (preceding atom to its parent)', 'p:wg class=pp\n  w:word lemma=ἐν\n  >',
    [q('p', 'wg', eq('class', 'pp')), q('w', 'word', eq('lemma', 'ἐν'))], [rel('p', 'contains', 'w'), rel('p', 'canonical_precedes', 'w')]),
];
