# Search contract

- Call `syntax_describe` with `{}` for versions. Add `corpus` for the field
  map, edge endpoints and limits. Add `type` and `field` for frequent values.
  All searches require the exact corpus version. Hebrew lexical filters apply
  to `morpheme`; Hebrew `word` groups morphemes. Greek slots are `word`. Describe
  also gives each corpus's `slotType`, `sections`, `parent` edge and `licence`.
- Pass the [Hebrew](../examples/hebrew.json) or [Greek](../examples/greek.json) JSON
  shape directly to `syntax_search` or use `node dist/cli.js -` with JSON on stdin.
  Use `eq`, `ne` (also true when the value is missing, like TF `f#v`), `in`,
  integer `lt`/`gt`, text `regex` (RE2, unanchored), `exists`, `missing`, `all`
  and `any` in `where`. No implicit lexical normalization, distinctness or order.
- `contains` is exact slot inclusion, excluding self. `parent_of` is a direct
  edge of the corpus's declared parent edge (Macula `wg_wg`; for a corpus
  without one, use `contains` or a named edge). Use `{"from":"x","op":"edge","name":"frame","to":"y"}` to
  follow another declared link. `same_node`, `different_node`, `same_slots`,
  `different_slots`, `overlaps`, `disjoint`, `precedes`, `immediately_precedes`,
  `same_first_slot`, `same_last_slot` and `same_boundary` are also available.
  Compare features of two variables with
  `{"from":"a","op":"feature","field":"case_","compare":"eq","to":"b"}`
  (`to_field` names a different field; `eq`, `ne`, `lt`, `gt`).
  Every variable must connect to the unit through a relation other than
  `precedes`, `different_node`, `different_slots`, `disjoint` or `feature`;
  these are additional constraints. See the
  [Text-Fabric compatibility table](text-fabric-compatibility.md).
- Optional `scope` takes the corpus's own Text-Fabric section values: `book`,
  optional `chapter` and `verse` (Macula uses OSIS book IDs), or `section` as a
  list of one to three section values (for example `["John", 3]`). Add `match` of
  `overlap` (default) or `within`. It filters the return unit without clipping
  its members. No automatic cross-corpus or reference mapping.
- `return.mode` is `bindings`, `units`, or `count`. Always specify `unit`.
  In unit mode `include_bindings:true` gives one deterministic witness per unit.
  Use `include_text:true` for slot-ordered unit text with gaps marked. Evidence
  preserves IDs as decimal strings. For counts supply `measure` of `units`,
  `bindings`, or `verses` (the last requires `of` naming the counted variable).
  Counts ignore page size. Repeat the same request with its `cursor` for the
  next page. Cursors bind to the local release and pattern, not a user identity.
- `pattern` may also be a Text-Fabric search template, parsed against the corpus
  profile into the same JSON pattern, including quantifiers (`/without/`,
  `/where/` … `/have/`, `/with/` … `/or/`).
- Limits: 8 atoms in a pattern and 24 with quantifier atoms, 12 relations, 32
  filter leaves, depth 4, 50 values per `in`, 4 quantifiers per atom, 8
  alternatives, quantifiers nested 4 deep, distances up to 1,000 slots,
  templates up to 8,192 characters, 100 rows per page, 256 KiB search payload. Up to two database calls
  execute at once per process; 16 more can wait in arrival order. The 5-second
  deadline includes queue time. The engine has a 1 GB memory budget.
  Timeouts, invalid patterns and unavailable versions are errors, not zero hits.

This implements a local subset of [Text-Fabric search semantics](https://annotation.github.io/text-fabric/tf/about/searchusage.html),
not a general Text-Fabric interpreter. Non-commercial corpora are served only
when enabled ([integration](integration.md)). For a hosted port,
retain the compiler and engine, replace local catalog opening and discovery
with an authorized release resolver and read-only attachment, and authenticate
clients and cursors. Do not expose the local stdio process as a network service.
