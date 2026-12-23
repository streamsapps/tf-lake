import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  fieldFor, fieldsFor, invalid, limits, SearchError, unconnected,
  type Parameter, type Pattern, type PatternNode, type Profile, type Quantifier, type Search,
} from './contract.ts';

type Node = PatternNode;
type Filter = NonNullable<Node['where']>;
type Relation = Pattern['relations'][number];
type EdgeFilter = NonNullable<Extract<Relation, { op: 'edge' }>['value']>;
/** A search whose pattern is JSON (a template already parsed against the corpus profile). */
export type Query = Omit<Search, 'pattern'> & { pattern: Pattern };

const pageKey = z.strictObject({
  query: z.string(), key: z.array(z.string().regex(/^[1-9]\d{0,17}$/)).max(limits.nodes + 1),
});

function decode(cursor: string, query: string, width: number) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString());
  } catch (error) {
    if (error instanceof SyntaxError) invalid('Malformed cursor');
    throw error;
  }
  const decoded = pageKey.safeParse(parsed);
  if (!decoded.success || decoded.data.query !== query || decoded.data.key.length !== width) {
    invalid('Cursor does not match this release and pattern');
  }
  return decoded.data.key.map(BigInt);
}

const hasRegex = (f: Filter): boolean =>
  'all' in f ? f.all.some(hasRegex) : 'any' in f ? f.any.some(hasRegex) : f.op === 'regex';
const edgeRegex = (f: EdgeFilter): boolean => 'all' in f ? f.all.some(edgeRegex) : f.op === 'regex';
const subpatterns = (q: Quantifier) => q.kind === 'with' ? q.alternatives : q.kind === 'where' ? [q.pattern, q.have] : [q.pattern];
// DuckDB reports a malformed RE2 pattern only as an Invalid Input Error at execution.
export const usesRegex = (pattern: Pattern): boolean =>
  pattern.nodes.some(n => (n.where !== undefined && hasRegex(n.where))
    || (n.quantifiers ?? []).some(q => subpatterns(q).some(usesRegex)))
  || pattern.relations.some(r => (r.op === 'feature' && r.ignore !== undefined)
    || (r.op === 'edge' && r.value !== undefined && edgeRegex(r.value)));

type Scope = NonNullable<Search['scope']>;

// Text-Fabric section levels requested by a scope, typed by the profile's section features.
function levelsOf(scope: Scope, p: Profile) {
  if (!('section' in scope) && scope.verse !== undefined && scope.chapter === undefined) {
    invalid('A verse scope requires a chapter');
  }
  const values = 'section' in scope ? scope.section
    : [scope.book, scope.chapter, scope.verse].filter(v => v !== undefined);
  if (values.length > p.sections.length) {
    invalid(`${p.profile} has ${p.sections.length} section levels: ${p.sections.map(s => s.type).join(', ') || 'none'}`);
  }
  return values.map((value, i) => {
    const level = p.sections[i]!;
    if (typeof value !== (level.kind === 'BIGINT' ? 'number' : 'string')) {
      invalid(`${level.type} (${level.feature}) values are ${level.kind === 'BIGINT' ? 'integers' : 'text'}`);
    }
    return { ...level, value, column: `s${i + 1}` };
  });
}

const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;

// A TF `fmt:` template (`{a/b}` = first present feature, literal text between) as SQL over one row.
// Mirrors templateSql in graph/profile.mjs, which renders the published slot index.
function templateSql(template: string) {
  const parts: string[] = [];
  let at = 0;
  for (const m of template.matchAll(/\{([^{}]*)\}/g)) {
    if (m.index > at) parts.push(quote(template.slice(at, m.index)));
    const fields = m[1]!.split('/');
    if (!fields.every(f => identifier.test(f))) throw new SearchError('version_unavailable', `Unsupported text template ${template}`);
    parts.push(`coalesce(${fields.map(f => `"${f}"::VARCHAR`).join(', ')}, '')`);
    at = m.index + m[0].length;
  }
  if (at < template.length) parts.push(quote(template.slice(at)));
  return `concat(${parts.join(', ')})`;
}

/**
 * Slot locations computed from the slot rows, for a lake published without a slot index table
 * (a host's shared Macula lake). Same columns and headings as the published index; `section` is the
 * tuple of section values. Requires the section features and the text template on the slot type.
 */
export function derivedIndex(p: Profile, source: string) {
  const onSlot = p.fields[p.slotType] ?? {};
  if (p.text.type !== p.slotType || !p.sections.every(s => Object.hasOwn(onSlot, s.feature))) {
    throw new SearchError('version_unavailable', `${p.profile} needs a slot index table`);
  }
  const n = p.sections.length;
  const v = (i: number) => `s${i}::VARCHAR`;
  const ref = [null, v(1), `concat_ws(' ', ${v(1)}, ${v(2)})`,
    `concat_ws(' ', ${v(1)}, nullif(concat_ws(':', ${v(2)}, ${v(3)}), ''))`][n];
  const levels = p.sections.map((_, i) => `s${i + 1}`);
  return `(SELECT slot, ${n ? `row(${levels.join(', ')})` : 'NULL'} AS section,
      ${ref ? `nullif(${ref}, '')` : 'NULL::VARCHAR'} AS ref, slot AS text_node, slot AS text_first,
      slot AS text_last, text${levels.map(l => `, ${l}`).join('')}
    FROM (SELECT __tf_node slot, ${templateSql(p.text.template)} text${p.sections.map((s, i) => `, "${s.feature}" s${i + 1}`).join('')}
      FROM ${source} WHERE __tf_otype = ${quote(p.slotType)}))`;
}

// The top section feature when every slot carries it as a certified key (Macula `book_id`, the
// layout partition). Nodes of types certified on it share it with their slots, so hosted lakes prune
// whole partitions by it. Other corpora have no certified keys and are not pruned.
export function pruneKey(p: Profile) {
  const top = p.sections[0];
  return top && p.keys[p.slotType]?.includes(top.feature) ? top : null;
}

// Parameters are numbered (`$k`): quantifier sub-patterns put SQL inside scans that are built later.
function matchPlan(request: Query, p: Profile, source: string, slots: string, projection: string[] = []) {
  const { pattern, return: output, scope } = request;
  const params: Parameter[] = [];
  const bind = (v: Parameter) => { params.push(v); return `$${params.length}`; };
  const ctes: string[] = [];
  let leaves = 0, atoms = 0, subs = 0;
  function leaf() {
    if (++leaves > limits.filters) invalid(`At most ${limits.filters} feature filters`);
  }
  function predicate(type: string, f: Filter): string {
    if ('all' in f || 'any' in f) {
      const children = 'all' in f ? f.all : f.any;
      return `(${children.map(c => predicate(type, c)).join('all' in f ? ' AND ' : ' OR ')})`;
    }
    leaf();
    const kind = fieldFor(p, type, f.field);
    const key = `"${f.field}"`;
    if (!('value' in f)) return `${key} IS ${f.op === 'exists' ? 'NOT ' : ''}NULL`;
    if (f.op === 'regex') {
      // Text-Fabric `f~re`: unanchored search on a present string value (RE2 syntax).
      if (kind !== 'VARCHAR') invalid('Only text features support regex');
      return `regexp_matches(${key}, ${bind(f.value)})`;
    }
    const values = Array.isArray(f.value) ? f.value : [f.value];
    if (values.some(v => typeof v !== (kind === 'BIGINT' ? 'number' : 'string'))) {
      invalid(`${type}.${f.field} requires ${kind} values`);
    }
    if (f.op === 'in') return `${key} IN (${values.map(bind).join(',')})`;
    // Text-Fabric `f#v` also matches nodes without a value.
    if (f.op === 'ne') return `(${key} IS NULL OR ${key} <> ${bind(f.value)})`;
    if (f.op !== 'eq' && kind !== 'BIGINT') invalid('Only integers support lt and gt');
    return `${key} ${{ eq: '=', lt: '<', gt: '>' }[f.op]} ${bind(f.value)}`;
  }
  // Text-Fabric `-e=v>` etc. on the `value` of a valued edge's struct `e`.
  function edgeValue(f: EdgeFilter, kind: 'VARCHAR' | 'BIGINT', key: string): string {
    if ('all' in f) return `(${f.all.map(c => edgeValue(c, kind, key)).join(' AND ')})`;
    leaf();
    if (f.op === 'regex') {
      if (kind !== 'VARCHAR') invalid('Only text edge values support regex');
      return `regexp_matches(e.value, ${bind(f.value)})`;
    }
    const values = Array.isArray(f.value) ? f.value : [f.value];
    if (values.some(v => typeof v !== (kind === 'BIGINT' ? 'number' : 'string'))) invalid(`${key} requires ${kind} values`);
    if (f.op === 'in') return `e.value IN (${values.map(bind).join(',')})`;
    if (f.op === 'ne') return `(e.value IS NULL OR e.value <> ${bind(f.value)})`;
    if (f.op !== 'eq' && kind !== 'BIGINT') invalid('Only integers support lt and gt');
    return `e.value ${{ eq: '=', lt: '<', gt: '>' }[f.op]} ${bind(f.value)}`;
  }

  function scoped(n: Node, scope: Scope) {
    const tests: string[] = [];
    const levels = levelsOf(scope, p);
    const slotKeys = p.keys[p.slotType] ?? [];
    // Certified slot keys filter slots directly; otherwise resolve sections in the slot index.
    const direct = levels.every(l => slotKeys.includes(l.feature));
    const onSlots = () => levels.map(l => `"${l.feature}" = ${bind(l.value)}`).join(' AND ');
    const requested = () => direct
      ? `SELECT __tf_node k FROM ${source} WHERE __tf_otype = ${bind(p.slotType)} AND ${onSlots()}`
      : `SELECT slot k FROM ${slots} WHERE ${levels.map(l => `${l.column} = ${bind(l.value)}`).join(' AND ')}`;
    if (n.type === p.slotType) return [direct ? onSlots() : `__tf_node IN (${requested()})`];
    // A key certified on the unit type and its slots prunes candidates (and partitions) before membership.
    const keyed = levels.filter(l => p.keys[n.type]?.includes(l.feature) && slotKeys.includes(l.feature));
    const prune = () => keyed.map(l => ` AND "${l.feature}" = ${bind(l.value)}`).join('');
    for (const l of keyed) tests.push(`"${l.feature}" = ${bind(l.value)}`);
    // Resolve scope once per unit, not once per full binding. Never trim the unit's slots.
    tests.push(`__tf_node IN (
          SELECT member_id FROM (
            SELECT __tf_node member_id, __tf_slot_count needed, unnest(__tf_slots) k
            FROM ${source} WHERE __tf_otype = ${bind(n.type)}${prune()}
          ) members JOIN (${requested()}) requested USING (k)
          GROUP BY member_id ${scope.match === 'within' ? 'HAVING count(*) = max(needed)' : ''}
        )`);
    return tests;
  }

  // One scan per atom: its type, filters, the scope (on the unit) and its quantifiers.
  function scan(name: string, n: Node, extra: string[]) {
    if (++atoms > limits.atoms) invalid(`At most ${limits.atoms} atoms in a pattern and its quantifiers`);
    fieldsFor(p, n.type);
    const tests = [`__tf_otype = ${bind(n.type)}`];
    if (n.where) tests.push(predicate(n.type, n.where));
    tests.push(...extra);
    if (!n.quantifiers?.length) {
      ctes.push(`${name} AS (SELECT * FROM ${source} WHERE ${tests.join(' AND ')})`);
      return;
    }
    const base = `${name}_q`;
    ctes.push(`${base} AS (SELECT * FROM ${source} WHERE ${tests.join(' AND ')})`);
    const checks = n.quantifiers.map(q => quantifier(n, base, q));
    ctes.push(`${name} AS (SELECT * FROM ${base} WHERE ${checks.join(' AND ')})`);
  }

  // Text-Fabric quantifiers as sets of the atom's candidates, from sub-patterns that start with the atom
  // (bound to its unquantified scan). Only the atom's own ID is visible inside them.
  function quantifier(n: Node, base: string, q: Quantifier) {
    const tag = `q${subs++}`;
    const parent: Node = { id: n.id, type: n.type };
    const matches = (nodes: Node[], relations: Relation[], given: string[], prefix: string) =>
      bindings([parent, ...nodes], relations, given, n.id, { tag: `${tag}${prefix}` });
    switch (q.kind) {
      case 'without':
        return `__tf_node NOT IN (SELECT id0 FROM (${matches(q.pattern.nodes, q.pattern.relations, [base], '').sql}))`;
      case 'where': {
        // Every match of the /where/ part extends to a match of /where/ and /have/ together.
        const all = matches(q.pattern.nodes, q.pattern.relations, [base], 'w');
        const have = matches([...q.pattern.nodes, ...q.have.nodes], [...q.pattern.relations, ...q.have.relations], all.names, 'h');
        const columns = all.names.map((_, i) => `id${i}`).join(', ');
        return `__tf_node NOT IN (SELECT id0 FROM (SELECT ${columns} FROM (${all.sql})
          EXCEPT SELECT ${columns} FROM (${have.sql})))`;
      }
      case 'with':
        return `__tf_node IN (${q.alternatives.map((o, i) =>
          `SELECT id0 FROM (${matches(o.nodes, o.relations, [base], `a${i}`).sql})`).join(' UNION ')})`;
    }
  }

  /**
   * The matches of `nodes` under `relations`, as columns `id<i>`. The first `given.length` nodes are
   * bound to existing scans; the others get their own. Every node must reach `root` structurally.
   */
  function bindings(nodes: Node[], relations: Relation[], given: string[], root: string, options: {
    tag: string; scoped?: string; projection?: string[]; start?: boolean;
  }) {
    const { tag } = options;
    const ids = new Map<string, number>();
    for (const [i, n] of nodes.entries()) {
      if (ids.has(n.id)) invalid('Duplicate node ID');
      ids.set(n.id, i);
    }
    const index = (id: string) => ids.get(id) ?? invalid(`Unknown variable: ${id}`);
    const top = index(root);
    // Scans are CTEs; `alias` names a node within this match (a sub-pattern rebinds its parent's scan).
    const alias = nodes.map((_, i) => `${tag}n${i}`);
    const names = nodes.map((n, i) => {
      if (i < given.length) return given[i]!;
      scan(alias[i]!, n, scope && options.scoped === n.id ? scoped(n, scope) : []);
      return alias[i]!;
    });
    const from = names.map((name, i) => name === alias[i] ? name : `${name} ${alias[i]}`);
    const where: string[] = [];
    // Feature comparisons, `disjoint` and `canonical_precedes` never connect variables; DuckDB would still
    // plan them as (equi- or nested-loop) joins between the compared nodes. That explodes on low-cardinality
    // features (grammatical number or case), and the slot-list tests cross whole scans before the joins that relate
    // them (Greek `gr-disjoint` tested every sentence and vp pair against every vp: 1.25 billion tests).
    // They are applied to the structural matches above a LIMIT, which no filter is pushed through.
    const late: string[] = [];
    const connected = nodes.map(() => new Set<number>());
    function relation(r: Relation, ordinal: number) {
      const i = index(r.from), j = index(r.to);
      const left = nodes[i]!.type, right = nodes[j]!.type;
      const a = alias[i]!, b = alias[j]!;
      const x = `${a}.__tf_node`, y = `${b}.__tf_node`;
      const s = `${a}.__tf_slots`, t = `${b}.__tf_slots`;
      if (!unconnected.has(r.op)) {
        connected[i]!.add(j);
        connected[j]!.add(i);
      }
      const bridge = `${tag}link${ordinal}`;
      const explode = (list: string, target: string) => {
        from.push(`(SELECT __tf_node AS src, unnest(${list}) AS dst FROM ${names[i]}) ${bridge}`);
        return `${bridge}.src = ${x} AND ${bridge}.dst = ${target}`;
      };
      switch (r.op) {
        case 'edge':
        case 'parent_of': {
          const key = r.op === 'edge' ? r.name : p.parent ?? invalid(`${p.profile} has no parent edge; use edge`);
          if (!Object.hasOwn(p.edges, key)) invalid(`Unknown edge ${key}`);
          const edge = p.edges[key]!;
          const links = (tail: string, head: string) => edge.pairs.some(pair => pair[0] === tail && pair[1] === head);
          const either = r.op === 'edge' && r.direction === 'either';
          const forward = links(left, right), backward = either && links(right, left);
          if (!forward && !backward) {
            invalid(`${key} links ${edge.pairs.map(([from, to]) => `${from} -> ${to}`).join(', ')}`);
          }
          const value = r.op === 'edge' && r.value
            ? edgeValue(r.value, edge.kind === 'integer' ? 'BIGINT' : edge.kind === 'text' ? 'VARCHAR'
              : invalid(`Edge ${key} has no values`), key)
            : null;
          const list = edge.kind === 'link' ? `"${key}"` : `list_transform("${key}", lambda e: e.target)`;
          if (forward && !backward && !value) return explode(list, y);
          // Pairs (src, dst) from the edges of `node`, which is src when `out`. UNION matches by position.
          const pairs = (node: string, out: boolean) => value
            ? `SELECT ${out ? '__tf_node AS src, e.target AS dst' : 'e.target AS src, __tf_node AS dst'}
              FROM (SELECT __tf_node, unnest("${key}") AS e FROM ${node}) WHERE ${value}`
            : `SELECT ${out ? `__tf_node AS src, unnest(${list}) AS dst` : `unnest(${list}) AS src, __tf_node AS dst`} FROM ${node}`;
          // An edge in either direction is one pair, also where both directions exist.
          const branches = [...forward ? [pairs(names[i]!, true)] : [], ...backward ? [pairs(names[j]!, false)] : []];
          from.push(`(${branches.join(' UNION ')}) ${bridge}`);
          return `${bridge}.src = ${x} AND ${bridge}.dst = ${y}`;
        }
        case 'contains': {
          if (left === p.slotType) invalid(`A ${p.slotType} slot cannot contain nodes`);
          // Keys certified on both endpoint types (every member slot shares the value) join exactly.
          const shared = (p.keys[left] ?? []).filter(k => p.keys[right]?.includes(k));
          if (shared.length) {
            const exact = right === p.slotType ? `list_contains(${s}, ${y})` : `list_has_all(${s}, ${t})`;
            return `${shared.map(k => `${a}."${k}" = ${b}."${k}"`).join(' AND ')} AND ${x} <> ${y} AND ${exact}`;
          }
          if (right === p.slotType) return explode('__tf_slots', y);
          // Avoid carrying book-sized lists on every candidate pair. Certified sets have no duplicate slots.
          from.push(`(SELECT l.src, r.dst
          FROM (SELECT __tf_node src, unnest(__tf_slots) k FROM ${names[i]}) l
          JOIN (SELECT __tf_node dst, __tf_slot_count size_needed, unnest(__tf_slots) k FROM ${names[j]}) r USING (k)
          GROUP BY l.src, r.dst HAVING count(*) = max(r.size_needed)) ${bridge}`);
          return `${bridge}.src = ${x} AND ${bridge}.dst = ${y}${left === right ? ` AND ${x} <> ${y}` : ''}`;
        }
        case 'same_node': return `${x} = ${y}`;
        case 'different_node': return `${x} <> ${y}`;
        case 'same_slots': return `${a}.__tf_first_slot = ${b}.__tf_first_slot AND ${s} = ${t}`;
        case 'different_slots': return `${s} <> ${t}`;
        case 'disjoint': return `NOT list_has_any(${s}, ${t})`;
        case 'feature': {
          // Text-Fabric `.f=g.` etc.: types must agree; values must be present except for `.f#g.`.
          const other = r.to_field ?? r.field;
          const kind = fieldFor(p, left, r.field);
          if (kind !== fieldFor(p, right, other)) invalid(`${r.field} and ${other} have different types`);
          const u = `${a}."${r.field}"`, v = `${b}."${other}"`;
          const present = `${u} IS NOT NULL AND ${v} IS NOT NULL`;
          if (r.ignore !== undefined) {
            // `.f~re~g.`: equal once every match of re is removed from both values.
            if (r.compare !== 'eq') invalid('ignore only applies to eq comparisons');
            if (kind !== 'VARCHAR') invalid('Only text features support regex comparisons');
            const re = bind(r.ignore);
            return `${present} AND regexp_replace(${u}, ${re}, '', 'g') = regexp_replace(${v}, ${re}, '', 'g')`;
          }
          // TF: a missing value is unequal to any value, and to another missing value. Context-Fabric
          // 0.6.0 deviates and requires both values.
          if (r.compare === 'ne') return `(${u} IS NULL OR ${v} IS NULL OR ${u} <> ${v})`;
          return `${present} AND ${u} ${{ eq: '=', lt: '<', gt: '>' }[r.compare]} ${v}`;
        }
        case 'overlaps':
          from.push(`(SELECT DISTINCT l.src, r.dst
          FROM (SELECT __tf_node src, unnest(__tf_slots) k FROM ${names[i]}) l
          JOIN (SELECT __tf_node dst, unnest(__tf_slots) k FROM ${names[j]}) r USING (k)) ${bridge}`);
          return `${bridge}.src = ${x} AND ${bridge}.dst = ${y}`;
        case 'precedes': return `${a}.__tf_last_slot < ${b}.__tf_first_slot`;
        case 'canonical_precedes': {
          // Text-Fabric canonical order: slot sequences, an embedder before what it starts with; on equal
          // slots, types by descending mean slot count, then node number.
          const tie = left === right ? `${x} < ${y}` : `coalesce((SELECT CASE WHEN l.m > r.m THEN true WHEN l.m < r.m THEN false END
            FROM (SELECT avg(__tf_slot_count) m FROM ${source} WHERE __tf_otype = ${bind(left)}) l,
              (SELECT avg(__tf_slot_count) m FROM ${source} WHERE __tf_otype = ${bind(right)}) r), ${x} < ${y})`;
          const end = '9223372036854775807';
          return `CASE WHEN ${s} = ${t} THEN ${tie} ELSE list_append(${s}, ${end}) < list_append(${t}, ${end}) END`;
        }
        case 'same_first_slot':
        case 'same_last_slot':
        case 'same_boundary':
        case 'immediately_precedes': {
          // Text-Fabric proximity (`=k:` `:k=` `:k:` `<k:`): at most `distance` slots apart.
          const k = r.distance ?? 0;
          const near = (u: string, v: string) => k ? `${v} BETWEEN ${u} - ${k} AND ${u} + ${k}` : `${u} = ${v}`;
          const first = near(`${a}.__tf_first_slot`, `${b}.__tf_first_slot`);
          const last = near(`${a}.__tf_last_slot`, `${b}.__tf_last_slot`);
          if (r.op === 'same_first_slot') return first;
          if (r.op === 'same_last_slot') return last;
          // A band join on first slots; DuckDB would otherwise pair one bound of each slot in an IEJoin.
          if (r.op === 'same_boundary') return k ? `${first} AND abs(${a}.__tf_last_slot - ${b}.__tf_last_slot) <= ${k}` : `${first} AND ${last}`;
          return near(`${a}.__tf_last_slot + 1`, `${b}.__tf_first_slot`);
        }
      }
    }
    const after = new Set(['feature', 'disjoint', 'canonical_precedes']);
    relations.forEach((r, i) => {
      const test = relation(r, i);
      // Slot lists compare element by element, so `from` never starts after `to`. That range condition
      // stays a join condition: it is cheap, and it discards pairs before the containment checks.
      if (r.op === 'canonical_precedes') {
        where.push(`${alias[index(r.from)]}.__tf_first_slot <= ${alias[index(r.to)]}.__tf_first_slot`);
      }
      (after.has(r.op) ? late : where).push(test);
    });
    const reached = new Set([top]);
    for (const i of reached) for (const j of connected[i]!) reached.add(j);
    if (reached.size !== nodes.length) invalid('Connect every variable with a structural relation, not only order or inequality');

    const select = nodes.map((_, i) => `${alias[i]}.__tf_node AS id${i}`);
    select.push(...options.projection ?? []);
    if (options.start) select.push(`${alias[top]}.__tf_first_slot AS start_slot`);
    select.push(...late.map((c, k) => `(${c}) AS late${k}`));
    const structural = `SELECT ${select.join(', ')}
    FROM ${from.join(', ')}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
    const columns = late.map((_, k) => `late${k}`);
    const sql = late.length
      ? `SELECT * EXCLUDE (${columns.join(', ')}) FROM (${structural}
    LIMIT 9223372036854775807) WHERE ${columns.join(' AND ')}`
      : structural;
    return { names, sql, index };
  }

  const { sql, index } = bindings(pattern.nodes, pattern.relations, [], output.unit, {
    tag: '', scoped: output.unit, projection, start: true,
  });
  const unit = index(output.unit);
  return { match: `WITH ${ctes.join(', ')} ${sql}`, params, index, unit, bind };
}

// Internal benchmark boundary: all atom IDs, with no ordering, hydration or page truncation.
export function compileBindings(request: Query, p: Profile, source: string, slots: string) {
  const { match, params } = matchPlan(request, p, source, slots);
  return { sql: `SELECT * EXCLUDE (start_slot) FROM (${match})`, params };
}

interface QueryPlan {
  sql: string;
  params: Parameter[];
  variables: Node[];
  columns: string[];
  /** Per-variable `prune<i>` columns holding the prune key, when every variable's type certifies it. */
  pruned: string[];
  cursorFor(row: Record<string, unknown>): string;
}

export function compile(request: Query, p: Profile, source: string, slots: string, catalogKey: string): QueryPlan {
  const { pattern: { nodes }, return: output, scope } = request;
  // Evidence can then be fetched from the partitions of the page's own values. Directed edges can
  // span them, so only key-certified types qualify.
  const key = pruneKey(p);
  const prunable = key && output.mode !== 'count' && nodes.every(n => p.keys[n.type]?.includes(key.feature));
  const { match, params, index, unit, bind } = matchPlan(request, p, source, slots,
    prunable ? nodes.map((_, i) => `n${i}."${key.feature}" AS prune${i}`) : []);
  const variables = output.mode === 'units' && !output.include_bindings ? [nodes[unit]!] : nodes;
  const columns = variables.map(n => `id${index(n.id)}`);
  const query = createHash('sha256').update(JSON.stringify([
    catalogKey, source, request.corpus, request.version, request.pattern, scope, output,
  ])).digest('base64url');
  const keys = ['start_slot', `id${unit}`];
  if (output.mode === 'bindings') keys.push(...columns.filter(k => k !== `id${unit}`));
  const cursorFor = (row: Record<string, unknown>) =>
    Buffer.from(JSON.stringify({ query, key: keys.map(k => row[k]) })).toString('base64url');
  const pruned = prunable ? variables.map(n => `prune${index(n.id)}`) : [];
  function plan(sql: string) { return { sql, params, variables, columns, pruned, cursorFor }; }
  if (output.mode === 'count') {
    if (request.cursor) invalid('Counts are not paged');
    if (output.measure === 'verses') {
      if (!output.of) invalid('Verse counts require return.of');
      if (!p.sections.length) invalid(`${p.profile} has no sections to count`);
      const id = `id${index(output.of)}`;
      // Verses are the lowest section level, whatever the corpus calls it.
      if (nodes[index(output.of)]!.type === p.slotType) {
        return plan(`WITH hits AS (${match})
          SELECT count(DISTINCT section) AS total FROM ${slots} WHERE slot IN (SELECT ${id} FROM hits)`);
      }
      return plan(`WITH hits AS (${match}), covered AS (
        SELECT unnest(__tf_slots) AS slot FROM ${source} WHERE __tf_node IN (SELECT ${id} FROM hits))
        SELECT count(DISTINCT section) AS total FROM ${slots} WHERE slot IN (SELECT slot FROM covered)`);
    }
    if (output.of) invalid('return.of is only for verses');
    return plan(`SELECT count(${output.measure === 'units' ? `DISTINCT id${unit}` : '*'}) AS total FROM (${match})`);
  }

  const seek = request.cursor
    ? `WHERE row(${keys.join(',')}) > row(${decode(request.cursor, query, keys.length).map(bind).join(',')})`
    : '';
  const projection = output.mode === 'units' && !output.include_bindings ? 'DISTINCT ' : '';
  const witness = output.mode === 'units' && output.include_bindings
    ? `QUALIFY row_number() OVER (PARTITION BY id${unit} ORDER BY ${columns.join(',')}) = 1` : '';
  return plan(`SELECT ${projection}start_slot, ${[...columns, ...pruned].join(',')} FROM (${match}) ${seek} ${witness}
    ORDER BY ${keys.join(',')} LIMIT ${bind(request.limit + 1)}`);
}
