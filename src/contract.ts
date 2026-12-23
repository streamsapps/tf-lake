import { z } from 'zod';

const corpus = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/);
const version = z.string().regex(/^[0-9a-f]{40}$/);
const table = z.string().regex(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/);
const fieldType = z.enum(['VARCHAR', 'BIGINT']);
// nuberea.structural-graph/2: any Text-Fabric projection, described by its sections, text format,
// certified equality keys and typed fields; graph/profiles holds the per-corpus overrides.
const profile = z.object({
  profile: corpus, contract: z.literal('nuberea.structural-graph/2'), dataset: z.string(), version,
  sha256: z.string(), licence: z.string(), commercial: z.boolean(), attribution: z.string(),
  relation: table, nodes: z.string(), slots: z.string(), index: table, slotType: name,
  sections: z.array(z.object({ type: name, feature: name, kind: fieldType })).max(3),
  text: z.object({ type: name, format: z.string(), template: z.string() }),
  parent: name.nullable(),
  keys: z.record(name, z.array(name)),
  fields: z.record(name, z.record(name, fieldType)),
  edges: z.record(name, z.object({
    kind: z.enum(['link', 'text', 'integer']), pairs: z.array(z.tuple([name, name])).min(1),
  })),
  excluded: z.array(z.string()),
});
export const releaseSchema = z.object({
  key: z.uuid(), snapshot: z.string().regex(/^[1-9]\d*$/),
  profiles: z.record(corpus, profile).refine(
    all => Object.entries(all).every(([key, p]) => key === p.profile), 'Profile keys must name their profile'),
});
// A shared DuckLake snapshot has no standalone source-file checksum and no slot index table
// (`index: null`): the engine then derives slot locations from the slot rows themselves.
export type Profile = Omit<z.infer<typeof profile>, 'sha256' | 'index'> & { index: string | null };
export type Release = { key: string; snapshot: string; profiles: Record<Profile['profile'], Profile> };

// `nodes` and `relations` bound each (sub-)pattern, `atoms` all of a request's patterns together;
// `depth` bounds filter nesting, `nesting` quantifiers within quantifiers.
export const limits = {
  nodes: 8, atoms: 24, relations: 12, filters: 32, depth: 4, values: 50,
  quantifiers: 4, alternatives: 8, nesting: 4, distance: 1000, template: 8192,
  rows: 100, bytes: 256 * 1024, timeout_ms: 5000, concurrent: 2, queued: 16,
};

const value = z.union([z.string().max(512), z.int()]);
const condition = z.discriminatedUnion('op', [
  z.strictObject({ field: name, op: z.enum(['exists', 'missing']) }),
  z.strictObject({ field: name, op: z.enum(['eq', 'ne', 'lt', 'gt']), value }),
  z.strictObject({ field: name, op: z.literal('regex'), value: z.string().min(1).max(256) }),
  z.strictObject({ field: name, op: z.literal('in'), value: z.array(value).min(1).max(limits.values) }),
]);
type Filter = z.infer<typeof condition> | { all: Filter[] } | { any: Filter[] };

// Bound recursion in the input schema itself, before walking an untrusted tree.
function filter(depth: number): z.ZodType<Filter, Filter> {
  if (depth === 1) return condition;
  const children = z.array(filter(depth - 1)).min(1).max(limits.filters);
  return z.union([condition, z.strictObject({ all: children }), z.strictObject({ any: children })]);
}

// Proximity operators take a `distance` in slots (Text-Fabric `<k:` `=k:` `:k=` `:k:`).
const proximity = ['immediately_precedes', 'same_first_slot', 'same_last_slot', 'same_boundary'] as const;
const plain = [
  'contains', 'parent_of', 'same_node', 'different_node', 'same_slots', 'different_slots',
  'overlaps', 'disjoint', 'precedes', 'canonical_precedes',
] as const;
export const operators = [...plain, ...proximity] as const;
export const filterOps = ['eq', 'ne', 'in', 'lt', 'gt', 'regex', 'exists', 'missing', 'all', 'any'] as const;
// Constraints that never join two variables on their own; a pattern still needs a structural path.
export const unconnected: ReadonlySet<string> = new Set([
  'different_node', 'different_slots', 'disjoint', 'precedes', 'canonical_precedes', 'feature',
]);
const regex = z.string().min(1).max(256);
// Conditions on the values of a valued edge (Text-Fabric `-e=v>`, `-e#v>`, `-e~re>`, `-e<n>`).
const edgeCondition = z.discriminatedUnion('op', [
  z.strictObject({ op: z.enum(['eq', 'ne', 'lt', 'gt']), value }),
  z.strictObject({ op: z.literal('regex'), value: regex }),
  z.strictObject({ op: z.literal('in'), value: z.array(value).min(1).max(limits.values) }),
]);
const endpoints = { from: name, to: name };
const relation = z.discriminatedUnion('op', [
  z.strictObject({ ...endpoints, op: z.enum(plain) }),
  z.strictObject({ ...endpoints, op: z.enum(proximity), distance: z.int().min(0).max(limits.distance).optional() }),
  z.strictObject({
    ...endpoints, op: z.literal('edge'), name, direction: z.literal('either').optional(),
    value: z.union([edgeCondition, z.strictObject({ all: z.array(edgeCondition).min(1).max(limits.filters) })]).optional(),
  }),
  z.strictObject({
    ...endpoints, op: z.literal('feature'), field: name, to_field: name.optional(),
    compare: z.enum(['eq', 'ne', 'lt', 'gt']),
    // Text-Fabric `.f~re~g.`: equal once every match of `ignore` is removed from both values.
    ignore: regex.optional(),
  }),
]);
type Relation = z.infer<typeof relation>;
// Shared by every pattern level, so defined once in JSON Schema (see patternOf).
const where = filter(limits.depth).meta({ id: 'filter' });
const relationRef = relation.meta({ id: 'relation' });
export interface Pattern { nodes: PatternNode[]; relations: Relation[] }
export interface PatternNode { id: string; type: string; where?: Filter; quantifiers?: Quantifier[] }
// Text-Fabric quantifiers on an atom; the parent's ID is visible inside, other outer IDs are not.
export type Quantifier =
  | { kind: 'without'; pattern: Pattern }
  | { kind: 'where'; pattern: Pattern; have: Pattern }
  | { kind: 'with'; alternatives: Pattern[] };

// Nested quantifier patterns, bounded in the schema like filters. Each level has a JSON Schema `$defs`
// entry (by its `id`), also where a converter inlines reused schemas (MCP tool listings): inlined, the
// four references per level would grow the listing to megabytes.
// A /have/ part may add only relations: its pattern has no atoms of its own.
function patternOf(nesting: number): { pattern: z.ZodType<Pattern, Pattern>; have: z.ZodType<Pattern, Pattern> } {
  const inner = nesting > 0 ? patternOf(nesting - 1) : null;
  const quantifiers = inner && z.array(z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('without'), pattern: inner.pattern }),
    z.strictObject({ kind: z.literal('where'), pattern: inner.pattern, have: inner.have }),
    z.strictObject({ kind: z.literal('with'), alternatives: z.array(inner.pattern).min(1).max(limits.alternatives) }),
  ])).min(1).max(limits.quantifiers);
  const node = z.strictObject({
    id: name, type: name, where: where.optional(),
    ...(quantifiers ? { quantifiers: quantifiers.optional() } : {}),
  }).meta({ id: `node${nesting}` });
  const level = (min: number, id: string) => z.strictObject({
    nodes: z.array(node).min(min).max(limits.nodes),
    relations: z.array(relationRef).max(limits.relations),
  }).meta({ id }) as unknown as z.ZodType<Pattern, Pattern>;
  return { pattern: level(1, `pattern${nesting}`), have: level(0, `have${nesting}`) };
}
export const patternSchema = patternOf(limits.nesting).pattern;
const sectionValue = z.union([z.string().min(1).max(64), z.int().positive()]);
const match = z.enum(['overlap', 'within']).default('overlap');
export const searchSchema = z.strictObject({
  corpus, version,
  // A JSON pattern, or a Text-Fabric search template the engine parses into one.
  pattern: z.union([z.string().min(1).max(limits.template), patternSchema]),
  // Section levels as in Text-Fabric's otext: book/chapter/verse name levels 1-3 whatever the corpus
  // calls them; section lists the levels in order.
  scope: z.union([
    z.strictObject({ book: sectionValue, chapter: sectionValue.optional(), verse: sectionValue.optional(), match }),
    z.strictObject({ section: z.array(sectionValue).min(1).max(3), match }),
  ]).optional(),
  return: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('bindings'), unit: name, include_text: z.boolean().default(false) }),
    z.strictObject({
      mode: z.literal('units'), unit: name, include_text: z.boolean().default(false),
      include_bindings: z.boolean().default(false),
    }),
    z.strictObject({
      mode: z.literal('count'), unit: name, measure: z.enum(['bindings', 'units', 'verses']), of: name.optional(),
    }),
  ]),
  limit: z.int().min(1).max(limits.rows).default(50),
  cursor: z.string().min(1).max(1024).optional(),
});
export const describeSchema = z.strictObject({
  corpus: corpus.optional(), type: name.optional(), field: name.optional(),
  limit: z.int().min(1).max(50).default(10),
});
export type Search = z.infer<typeof searchSchema>;
export type Describe = z.infer<typeof describeSchema>;
export type SearchInput = z.input<typeof searchSchema>;
export type DescribeInput = z.input<typeof describeSchema>;
export type Parameter = string | number | bigint;

export class SearchError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function invalid(message: string): never {
  throw new SearchError('invalid_pattern', message);
}

export function unavailable(corpus: string): never {
  throw new SearchError('version_unavailable', `Corpus ${corpus} is not available here; use syntax_describe`);
}

export function fieldsFor(p: Profile, type: string) {
  if (!Object.hasOwn(p.fields, type)) invalid(`Unknown node type ${type} for ${p.profile}`);
  return p.fields[type]!;
}

export function fieldFor(p: Profile, type: string, field: string) {
  const fields = fieldsFor(p, type);
  if (!Object.hasOwn(fields, field)) {
    throw new SearchError('unsupported_feature', `${field} is not registered on ${p.profile}.${type}`);
  }
  return fields[field]!;
}
