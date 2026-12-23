# Text-Fabric compatibility

This page records what the DuckLake structural search covers relative to Text-Fabric (TF)
search semantics and the Context-Fabric 0.6.0 Rust core, and how that is verified.
Run `npm run conformance` to reproduce every row marked *verified*.

## Data layer

Every NuBerea Text-Fabric projection (`tf-projection/parquet/corpus.parquet`) has the same one-table
layout, and the published DuckLake tables keep it unchanged, one row per node:

| TF component | DuckLake column | Verified by |
| --- | --- | --- |
| node number (slots first) | `__tf_node BIGINT` | TF export: `maxNode`/`maxSlot` equal the pinned counts |
| `otype` | `__tf_otype VARCHAR` | same |
| `oslots` | `__tf_slots BIGINT[]` (+ `__tf_first_slot`, `__tf_last_slot`, `__tf_slot_count`) | conformance on every slot relation |
| node feature | one typed column (`VARCHAR` or `BIGINT`) | exported feature inventory equals the Parquet inventory |
| edge feature, plain | `BIGINT[]` | Macula `-wg_wg>`, `-subjref>`, `-referent>`, `-participantref>` |
| edge feature, valued | `STRUCT(target, value)[]` | Macula `-frame>` |

`bench/context_fabric.py` exports the pinned DuckLake snapshot back to native `.tf` files,
Context-Fabric compiles them, and node/slot counts and the feature/edge inventory are checked
before any query runs. Node IDs are therefore identical in both systems and tuples can be compared
directly. The graph contract is `nuberea.structural-graph/2` ([model](../graph/structural-graph.v2.json)).

Version 2 keeps the node table of version 1 and makes the profile descriptor generic, which is why the
contract version was bumped rather than extended: an edge may now join several endpoint type pairs, and
a profile names its own slot type, sections, text format, optional parent edge,
certified keys and licence. Setup infers every edge's endpoint pairs from the Parquet file and checks the
slot type and the fields of each node type against it; [graph/profiles](../graph/profiles/) adds the pinned
revision, licence, TF `otext` sections and text format, certified keys, parent edge, layout, slot type and
the fields each node type may publish. Feature columns
whose TF names are not SQL identifiers are left out and listed in the descriptor's `excluded`.

Each corpus also gets a slot index table (`<relation>_slots`): for every slot its lowest section node,
the TF section heading, the typed section values and the text node and rendered `fmt:` text it belongs
to (which may be a non-slot type). It resolves scopes, references, text and verse counts for corpora
without certified keys. Setup validates it like the node table.

## Query semantics

`npm run conformance` runs each case once on Context-Fabric 0.6.0 (`S.search` on the TF template) and
on both DuckLake engines, twice each: with the JSON pattern, and with the template text itself through
the engines' [template front end](#template-front-end). It compares the complete sorted multiset of node
tuples. Variable order is atom order; duplicates are kept. Latest result: **all cases identical on both
engines, as JSON and as templates**, across 83 cases (66 SBLGNT, 17 Macula Hebrew), 2 to 94,755 tuples
per case, 806,011 tuples in all.

### Feature conditions

| TF | JSON `where` | Status |
| --- | --- | --- |
| `f=v` | `{field, op:"eq", value}` | verified |
| `f=a\|b` | `{field, op:"in", value:[a,b]}` | verified |
| `f#v` (true when f has no value) | `{field, op:"ne", value}` | verified (text and integer) |
| `f#a\|b` | `{all:[{op:"ne",value:a},{op:"ne",value:b}]}` | by composition |
| `f~re` (unanchored) | `{field, op:"regex", value}` | verified; RE2 syntax, text features only |
| `f<n`, `f>n` | `{field, op:"lt"\|"gt", value}` | verified; integer features only |
| `f` (has a value) | `{field, op:"exists"}` | verified |
| `f#` (no value) | `{field, op:"missing"}` | verified |
| `f*` (no condition) | omit the condition | trivially equivalent |
| several conditions on one atom | `{all:[...]}` | verified |
| disjunction across features in one atom | `{any:[...]}` | extension (no TF single-atom form) |

### Relations

| TF | JSON relation | Status |
| --- | --- | --- |
| indentation, `[[` | `contains` | verified for wg/slot, verse/slot, sentence/wg, chapter/wg, word/morpheme and wg/wg |
| `]]` | `contains` with `from`/`to` swapped | by symmetry |
| `=` | `same_node` | verified |
| `#` | `different_node` | verified |
| `==` | `same_slots` | verified |
| `##` | `different_slots` | verified |
| `&&` | `overlaps` | verified |
| `\|\|` | `disjoint` | verified |
| `<<`, `>>` | `precedes` (swap for `>>`) | verified |
| `<:`, `:>` | `immediately_precedes` (swap for `:>`) | verified |
| `=:` | `same_first_slot` | verified |
| `:=` | `same_last_slot` | verified |
| `::` | `same_boundary` | verified |
| `=k:`, `:k=`, `:k:` | `same_first_slot`, `same_last_slot`, `same_boundary` with `distance: k` | verified; at most k slots apart (inclusive), k = 0 is the exact relation, k ≤ 1,000 |
| `<k:`, `:k>` | `immediately_precedes` with `distance: k` (swap for `:k>`) | verified; the gap between a's last slot + 1 and b's first slot is at most k |
| `<`, `>` | `canonical_precedes` (swap for `>`) | verified, including equal slot sets of one type and of two types with equal mean size |
| `-e>`, `<e-` | `edge` with `name` (swap for `<e-`); `parent_of` for the profile's parent edge (Macula `wg_wg`) | verified for plain and valued edges |
| `<e>` | `edge` with `direction: "either"` | verified for plain and valued edges and `wg_wg`; one tuple per pair, also where edges run both ways |
| `-e=v>`, `-e=a\|b>`, `-e#v>`, `-e~re>`, `-e<n>`, `-e>n>` | `edge` with `value`: `{op, value}` as in `where`, or `{all:[...]}` | verified for `eq`, `in`, `ne` and `regex` on Macula `frame`, also backward and in either direction; `lt`/`gt` need an integer-valued edge; plain edges refuse values |
| `.f=g.`, `.f#g.`, `.f<g.`, `.f>g.` | `{op:"feature", field, to_field?, compare}` | verified, including across fields and over edges; `.f#g.` follows TF for a missing value ([deviation](#known-context-fabric-deviations)) |
| `.f~re~g.` | `feature` with `compare: "eq"` and `ignore: re` | verified; equal once every match of re is removed from both values (text features) |

Canonical order sorts nodes as TF's `N.walk()` does: by slot sequence, compared element by element with
a longer sequence first where one starts the other (an embedder before what it embeds); on equal slot
sets by type, larger mean slot count first; then by node number. That order matched Context-Fabric's
`N.walk()` for every node of both Macula corpora, including Hebrew verse and sentence, whose mean slot
counts are equal.

`different_node`, `different_slots`, `disjoint`, `precedes`, `canonical_precedes` and `feature` filter
pairs but never link variables on their own: every variable must still reach the return unit through
another relation.
This rejects patterns whose evaluation would be a cross product. Feature comparisons, `disjoint` and
`canonical_precedes` are applied to the structural matches rather than offered to DuckDB as join
conditions. On low-cardinality features such as grammatical number, an equi-join between the compared
nodes would otherwise run out of memory. As a nested-loop join condition, `disjoint` crossed
sentences with one vp scan and then tested each pair against the other, about 1.25 billion tests, before
the joins that relate them were applied (case `gr-disjoint`: 4.9 s before, 0.07 s now).
`canonical_precedes` did the same and timed out on pp pairs in a sentence (case `gr-canonical-sentence`).
It keeps one join condition: the first slot of the earlier node is at most that of the later one.

### Quantifiers

| TF | JSON node | Status |
| --- | --- | --- |
| `/without/` … `/-/` | `quantifiers: [{kind:"without", pattern}]` | verified: embedded atoms, siblings related through `..`, a disjointness test between its atoms, a quantifier inside a quantifier, a quantified embedded atom |
| `/where/` … `/have/` … `/-/` | `{kind:"where", pattern, have}` | verified, including `/have/` atoms embedded in `/where/` atoms, over an edge, and a `/have/` with only a relation (`have` may have no atoms) |
| `/with/` … `/or/` … `/-/` | `{kind:"with", alternatives:[...]}` | verified |

A quantifier belongs to one atom of a pattern (any pattern, so quantifiers nest). Its sub-patterns see
that atom's ID, which templates write as `..` or the atom's name, and their own atoms; outer IDs are
not visible, as in TF. A `/have/` part also sees the `/where/` atoms. Each sub-pattern must connect to
the quantified atom by structural relations, like any pattern, and its atoms never appear in results.
An atom matches when no match of the `/without/` part extends it; when every match of the `/where/`
part extends to a match of `/where/` and `/have/` together; when at least one `/with/` alternative
extends it.

Both engines compile a quantifier to a set of the atom's candidates rather than to a correlated
subquery: the sub-pattern's matches are computed once over all candidates of the (unquantified) atom,
then `NOT IN`, `IN`, or for `/where/` the matches that do not extend (`EXCEPT`), filter the atom's scan.
Limits: 4 quantifiers per atom, 8 alternatives, nesting 4 deep, 24 atoms in a request in all.

### Template front end

`pattern` may also be a TF template string (at most 8,192 characters). Each engine parses it against the
corpus profile, which types feature and edge values, into the JSON pattern above, then holds that to
the same schema and limits. Unnamed atoms get the IDs `_1`, `_2`, … in template order (quantifier atoms
included), so `return.unit` names them that way. The parser covers atoms (`name:type`, feature
conditions, `%` comments), indentation, relation lines, relation atoms (`<: word`), lone relations,
reference atoms (`b case_=dative` adds conditions to the node named `b`), feature lines, every
relation in the tables above and quantifiers. Every conformance template runs through it on both
engines. Anything else is rejected with `invalid_pattern` and the template line, never guessed.

### Known Context-Fabric deviations

TF documents `[[` as never holding between a node and itself, while holding between different
nodes with identical slots. Context-Fabric 0.6.0 checks slot inclusion only, so for two atoms of the
same type it also returns every `(n, n)` pair. For `a:wg class=cl` embedding `b:wg class=cl` in the
SBLGNT it returns 138,590 tuples. The TF-specified result is 94,755, which both DuckLake engines return
and which Context-Fabric also returns when `a # b` is added (case `gr-wg-wg-same-class`). Distinct
same-span nodes embed each other in both directions in all three implementations (`he-twins-embed`).

TF documents `.f#g.` as holding when one or both nodes have no value for the feature (two missing
values count as unequal). Context-Fabric 0.6.0 requires both values. For `gr-disagree` without the
`case_` conditions it returns 329 tuples where TF semantics, which both DuckLake engines follow, gives
1,831. With the value required on both atoms all three agree (cases `gr-disagree`, `he-subj-number`,
`gr-disagree-present`). `.f=g.`, `.f<g.`, `.f>g.` and `.f~re~g.` are false for a missing value in TF,
in Context-Fabric and here.

### Not yet supported

| TF construct | Note |
| --- | --- |
| Custom sets, `.` atoms | Search only named node types |
| Empty quantifier templates | Context-Fabric ignores them, which TF's definitions do not; rejected |
| `parent_of` without a declared parent edge | Use `contains` or a named edge |
| Non-identifier TF feature names | Excluded at publication and listed in `excluded` |

## Corpora

| Profile | Licence | Slot type | Nodes | Slots | Sections | Text (`fmt:text-orig-full`) | Conformance cases |
| --- | --- | --- | ---: | ---: | --- | --- | ---: |
| `hebrew` (Macula Hebrew) | CC BY 4.0 | morpheme | 1,168,923 | 475,911 | book_id / chapter / verse | `{text}{after}` on morpheme | 17 |
| `greek` (Macula SBLGNT) | CC BY 4.0 | word | 255,147 | 137,741 | book_id / chapter / verse | `{text}{after}` on word | 66 |

Both profiles have certified keys and a parent edge. Another Text-Fabric projection with the same Parquet
layout needs only a profile file in [graph/profiles](../graph/profiles/); without certified keys it uses
the generic slot-set paths (slot-list joins for `contains`, the slot index for scope), which the CI
fixture exercises. A profile whose licence excludes commercial use is served only by engines opened with
`nonCommercial: true` (or `--noncommercial`).

## Outside search

Context-Fabric's MCP server also offers corpus and feature description, passage text, node feature
lookup, result statistics and CSV export. Here, `syntax_describe` covers profiles, licences, sections,
typed fields, edges, limits and frequent values; `syntax_search` returns bindings, distinct units with a witness, or exact
counts (bindings, units, or covered verses), with slot-ordered text, references and per-node evidence.
Paging uses opaque cursors bound to the release and pattern. Distributions of feature values over a
result set and CSV export are not provided; NuBerea's other tools serve passage text.
