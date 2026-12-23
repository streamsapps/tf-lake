import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTemplate } from '../dist/template.js';
import { conformanceCases } from '../bench/conformance-cases.mjs';

// Only the field kinds matter to the front end: integers are typed, everything else stays text.
const integers = new Set(['chapter', 'verse', 'token_in_verse', 'sentence_index', 'wg_index']);
const types = ['book', 'chapter', 'verse', 'sentence', 'wg', 'word', 'morpheme'];
const fields = ['book_id', 'chapter', 'verse', 'lemma', 'case_', 'class', 'role', 'normalized', 'token_in_verse',
  'pos', 'morph', 'stem', 'number', 'gloss'];
const profile = {
  fields: Object.fromEntries(types.map(t => [t, Object.fromEntries(fields.map(f => [f, integers.has(f) ? 'BIGINT' : 'VARCHAR']))])),
  edges: {
    wg_wg: { kind: 'link' }, subjref: { kind: 'link' }, referent: { kind: 'link' }, participantref: { kind: 'link' },
    frame: { kind: 'text' }, rank: { kind: 'integer' },
  },
};
const parse = template => parseTemplate(template, profile);

// Rename top-level IDs to the case's IDs by atom position and compare relations as multisets.
function normalize(pattern, rename = new Map()) {
  const id = x => rename.get(x) ?? x;
  const relation = r => {
    const out = { ...r, from: id(r.from), to: id(r.to) };
    if (out.op === 'parent_of') Object.assign(out, { op: 'edge', name: 'wg_wg' });
    return JSON.stringify(Object.fromEntries(Object.entries(out).sort()));
  };
  const quantifier = q => q.kind === 'with'
    ? { ...q, alternatives: q.alternatives.map(a => normalize(a, rename)) }
    : { ...q, pattern: normalize(q.pattern, rename), ...(q.have ? { have: normalize(q.have, rename) } : {}) };
  return {
    nodes: pattern.nodes.map(n => ({ ...n, id: id(n.id), ...(n.quantifiers ? { quantifiers: n.quantifiers.map(quantifier) } : {}) })),
    relations: pattern.relations.map(relation).sort(),
  };
}

test('every conformance template parses to its JSON pattern', () => {
  for (const c of conformanceCases) {
    const { nodes } = c.request.pattern;
    let { relations } = c.request.pattern;
    // The template adds `a # b` only so Context-Fabric drops the self pairs that contains excludes.
    if (c.id === 'gr-wg-wg-same-class') relations = [...relations, { from: 'a', op: 'different_node', to: 'b' }];
    const parsed = parse(c.template);
    const rename = new Map(parsed.nodes.map((node, i) => [node.id, nodes[i]?.id]));
    assert.deepEqual(normalize(parsed, rename), normalize({ nodes, relations }), c.id);
  }
});

test('atoms, names, feature specs and escapes', () => {
  assert.deepEqual(parse('word lemma=ὁ case_=genitive|dative token_in_verse>2 gloss~^in\\ the$ role# number class*'), {
    nodes: [{
      id: '_1', type: 'word', where: {
        all: [
          { field: 'lemma', op: 'eq', value: 'ὁ' },
          { field: 'case_', op: 'in', value: ['genitive', 'dative'] },
          { field: 'token_in_verse', op: 'gt', value: 2 },
          { field: 'gloss', op: 'regex', value: '^in the$' },
          { field: 'role', op: 'missing' },
          { field: 'number', op: 'exists' },
        ],
      },
    }],
    relations: [],
  });
  assert.deepEqual(parse('word gloss=in\\ the\\|a lemma#a|b chapter=01').nodes[0].where, {
    all: [
      { field: 'gloss', op: 'eq', value: 'in the|a' },
      { field: 'lemma', op: 'ne', value: 'a' },
      { field: 'lemma', op: 'ne', value: 'b' },
      { field: 'chapter', op: 'eq', value: 1 },
    ],
  });
  // Regular expressions keep their escapes; feature lines continue the atom at any indentation.
  assert.deepEqual(parse('% a comment\nw:word lemma~^ἀπ\\S\n\n      case_=genitive\n  %').nodes, [{
    id: 'w', type: 'word', where: { all: [{ field: 'lemma', op: 'regex', value: '^ἀπ\\S' }, { field: 'case_', op: 'eq', value: 'genitive' }] },
  }]);
});

test('indentation embeds, relation atoms relate to the preceding sibling or a first child parent', () => {
  const p = parse('v:verse book_id=Jude\n  a:wg class=pp\n    word lemma=ἐν\n  <: word\n<: verse');
  assert.deepEqual(p.nodes.map(n => n.id), ['v', 'a', '_3', '_4', '_5']);
  assert.deepEqual(normalize(p).relations, normalize({
    nodes: p.nodes,
    relations: [
      { from: 'v', op: 'contains', to: 'a' }, { from: 'a', op: 'contains', to: '_3' },
      { from: 'v', op: 'contains', to: '_4' }, { from: 'a', op: 'immediately_precedes', to: '_4' },
      { from: 'v', op: 'immediately_precedes', to: '_5' },
    ],
  }).relations);
  const first = parse('p:wg class=pp\n  =: word lemma=ἐν');
  assert.deepEqual(first.relations, [{ from: 'p', op: 'contains', to: '_2' }, { from: 'p', op: 'same_first_slot', to: '_2' }]);
  // A lone relation relates the preceding atom at its indentation to its parent.
  assert.deepEqual(parse('p:wg class=pp\n  w:word\n    x:word\n  >').relations.at(-1),
    { from: 'p', op: 'canonical_precedes', to: 'w' });
  // A reference atom is a new atom on the same node.
  assert.deepEqual(parse('a:word lemma=ἐν\nb:word\na <: b\nb case_=dative'), {
    nodes: [
      { id: 'a', type: 'word', where: { field: 'lemma', op: 'eq', value: 'ἐν' } }, { id: 'b', type: 'word' },
      { id: '_3', type: 'word', where: { field: 'case_', op: 'eq', value: 'dative' } },
    ],
    relations: [{ from: 'b', op: 'same_node', to: '_3' }, { from: 'a', op: 'immediately_precedes', to: 'b' }],
  });
});

test('every relation operator, proximity, edges with values and feature comparisons', () => {
  const rel = op => parse(`a:word\nb:word\na ${op} b`).relations[0];
  const expected = {
    '=': ['same_node'], '#': ['different_node'], '==': ['same_slots'], '##': ['different_slots'],
    '&&': ['overlaps'], '||': ['disjoint'], '[[': ['contains'], ']]': ['contains', true], '<<': ['precedes'],
    '>>': ['precedes', true], '<:': ['immediately_precedes'], ':>': ['immediately_precedes', true],
    '=:': ['same_first_slot'], ':=': ['same_last_slot'], '::': ['same_boundary'],
    '<': ['canonical_precedes'], '>': ['canonical_precedes', true],
  };
  for (const [op, [name, swap]] of Object.entries(expected)) {
    assert.deepEqual(rel(op), swap ? { from: 'b', op: name, to: 'a' } : { from: 'a', op: name, to: 'b' }, op);
  }
  assert.deepEqual(rel('=2:'), { from: 'a', op: 'same_first_slot', to: 'b', distance: 2 });
  assert.deepEqual(rel(':3='), { from: 'a', op: 'same_last_slot', to: 'b', distance: 3 });
  assert.deepEqual(rel(':1:'), { from: 'a', op: 'same_boundary', to: 'b', distance: 1 });
  assert.deepEqual(rel('<2:'), { from: 'a', op: 'immediately_precedes', to: 'b', distance: 2 });
  assert.deepEqual(rel(':2>'), { from: 'b', op: 'immediately_precedes', to: 'a', distance: 2 });
  assert.deepEqual(rel('<0:'), { from: 'a', op: 'immediately_precedes', to: 'b' });
  assert.deepEqual(rel('-subjref>'), { from: 'a', op: 'edge', to: 'b', name: 'subjref' });
  assert.deepEqual(rel('<subjref-'), { from: 'b', op: 'edge', to: 'a', name: 'subjref' });
  assert.deepEqual(rel('<subjref>'), { from: 'a', op: 'edge', to: 'b', name: 'subjref', direction: 'either' });
  assert.deepEqual(rel('-frame=A0>'), { from: 'a', op: 'edge', to: 'b', name: 'frame', value: { op: 'eq', value: 'A0' } });
  assert.deepEqual(rel('<frame=A0|A1-'), { from: 'b', op: 'edge', to: 'a', name: 'frame', value: { op: 'in', value: ['A0', 'A1'] } });
  assert.deepEqual(rel('<frame#A0>'), { from: 'a', op: 'edge', to: 'b', name: 'frame', direction: 'either', value: { op: 'ne', value: 'A0' } });
  assert.deepEqual(rel('-frame~^A[0-9]$>'), { from: 'a', op: 'edge', to: 'b', name: 'frame', value: { op: 'regex', value: '^A[0-9]$' } });
  assert.deepEqual(rel('-rank>3>'), { from: 'a', op: 'edge', to: 'b', name: 'rank', value: { op: 'gt', value: 3 } });
  assert.deepEqual(rel('-frame*>'), { from: 'a', op: 'edge', to: 'b', name: 'frame' });
  assert.deepEqual(rel('.case_.'), { from: 'a', op: 'feature', to: 'b', field: 'case_', compare: 'eq' });
  assert.deepEqual(rel('.case_#case_.'), { from: 'a', op: 'feature', to: 'b', field: 'case_', compare: 'ne' });
  assert.deepEqual(rel('.token_in_verse<token_in_verse.'), { from: 'a', op: 'feature', to: 'b', field: 'token_in_verse', compare: 'lt' });
  assert.deepEqual(rel('.lemma>normalized.'), { from: 'a', op: 'feature', to: 'b', field: 'lemma', to_field: 'normalized', compare: 'gt' });
  assert.deepEqual(rel('.lemma~[ςν]$~normalized.'),
    { from: 'a', op: 'feature', to: 'b', field: 'lemma', to_field: 'normalized', compare: 'eq', ignore: '[ςν]$' });
  assert.deepEqual(rel('.lemma~a~b~lemma.'), { from: 'a', op: 'feature', to: 'b', field: 'lemma', compare: 'eq', ignore: 'a~b' });
});

test('quantifiers nest sub-patterns on their atom', () => {
  const p = parse([
    'v:verse book_id=Jude', '/without/', '  word lemma=θεός', '/-/', '/where/', '  c:wg class=cl', '/have/',
    '    w:word', '  c := w', '/-/', '/with/', 'x:word', '.. [[ x', '/or/', '  <: verse', '/-/',
    '  s:sentence',
  ].join('\n'));
  assert.deepEqual(p.nodes.map(n => n.id), ['v', 's']);
  assert.deepEqual(p.relations, [{ from: 'v', op: 'contains', to: 's' }]);
  assert.deepEqual(p.nodes[0].quantifiers, [
    {
      kind: 'without', pattern: {
        nodes: [{ id: '_2', type: 'word', where: { field: 'lemma', op: 'eq', value: 'θεός' } }],
        relations: [{ from: 'v', op: 'contains', to: '_2' }],
      },
    },
    {
      kind: 'where',
      pattern: { nodes: [{ id: 'c', type: 'wg', where: { field: 'class', op: 'eq', value: 'cl' } }], relations: [{ from: 'v', op: 'contains', to: 'c' }] },
      // /have/ continues /where/: w nests in c, and c is visible.
      have: { nodes: [{ id: 'w', type: 'word' }], relations: [{ from: 'c', op: 'contains', to: 'w' }, { from: 'c', op: 'same_last_slot', to: 'w' }] },
    },
    {
      kind: 'with', alternatives: [
        { nodes: [{ id: 'x', type: 'word' }], relations: [{ from: 'v', op: 'contains', to: 'x' }] },
        // A first child relation atom relates to the quantified atom and is embedded in it.
        { nodes: [{ id: '_6', type: 'verse' }], relations: [{ from: 'v', op: 'contains', to: '_6' }, { from: 'v', op: 'immediately_precedes', to: '_6' }] },
      ],
    },
  ]);
  // Quantifiers nest; inner templates see only their own atom and names.
  const nested = parse('v:verse\n/without/\n  c:wg class=cl\n  /without/\n    word lemma=θεός\n  /-/\n/-/');
  assert.deepEqual(nested.nodes[0].quantifiers[0].pattern.nodes[0].quantifiers[0].pattern.relations,
    [{ from: 'c', op: 'contains', to: '_3' }]);
  // Names are scoped: a /with/ alternative may reuse a name, the outer template may too.
  assert.doesNotThrow(() => parse('v:verse\n/with/\n  w:word\n/or/\n  w:wg\n/-/\n  w:word'));
});

test('unsupported or malformed templates are invalid patterns', () => {
  const invalid = [
    '', '% only a comment', '. lemma=ἐν', 'p:wg\n  .. lemma=ἐν', 'word lemma=ὁ % trailing comment', 'word lemma=',
    'word lemma<3', 'word chapter=x', 'word token_in_verse~1', 'a:word\nb:word\na<:b', 'a:word\nb:word\na <: c',
    'a:word\nb:word\na <: b c', 'a:word\na:word', 'w:word\nx:w', '1a:word', '_2:word', 'a.b:word',
    'a:word\nb:word\na -subjref=1> b', 'a:word\nb:word\na -frame#> b', 'a:word\nb:word\na ~~ b',
    'a:word\nb:word\na .lemma~~lemma. b', 'a:word\nb:word\na .lem-ma. b', 'word lemma-x=1',
    'v:verse\n/without/\n  word', 'v:verse\n/where/\n  word\n/-/', 'v:verse\n/without/\n/-/',
    'v:verse\n/where/\n  word\n/have/\n/-/', 'v:verse\n/where/\n  w:word\n/have/\n  lemma=x\n/-/',
    'v:verse\n  w:word\n/without/\n  word\n/-/', 'v:verse\n/without/\nword\n/without/\n  word\n/-/\n/-/',
    'v:verse\n  /without/\n  word\n  /-/', '/-/', 'v:verse\n/have/', 'v:verse\n/without/\n  word\n/or/\n  word\n/-/',
    'v:verse\n/without/\n  word\n/-/\n  lemma=x', 's:sentence\n  w:word\n  /without/\n  n:word\n  s [[ n\n  /-/',
    'p:wg\n  w:word\n    <', '<: word', 'v:verse\n    a:wg\n  b:wg', '  a:wg\nb:wg', 'p:wg\n<',
    'word\nlemma=x\n<: word\nlemma=y\na [[ b\ncase_=x', 'x'.repeat(8193),
    ['v:verse', ...Array.from({ length: 5 }, (_, i) => `${'  '.repeat(i)}/without/\n${'  '.repeat(i + 1)}word`),
      ...Array.from({ length: 5 }, (_, i) => `${'  '.repeat(4 - i)}/-/`)].join('\n'),
  ];
  for (const template of invalid) {
    assert.throws(() => parse(template), { code: 'invalid_pattern' }, JSON.stringify(template));
  }
});
