// Text-Fabric search templates as a front end for JSON patterns.
// Syntax and semantics follow https://annotation.github.io/text-fabric/tf/about/searchusage.html as
// Context-Fabric 0.6.0 parses it. Anything else is rejected with `invalid_pattern`, never guessed.
import { invalid, limits } from './contract.ts';

type Kind = 'VARCHAR' | 'BIGINT';
/** The part of a profile the front end needs to type feature and edge values. */
export interface TemplateProfile {
  fields: Record<string, Record<string, Kind>>;
  edges: Record<string, { kind: 'link' | 'text' | 'integer' }>;
}

type Value = string | number;
type Leaf =
  | { op: 'eq' | 'ne' | 'lt' | 'gt'; value: Value }
  | { op: 'in'; value: Value[] }
  | { op: 'regex'; value: string };
export type TemplateCondition = ({ field: string } & Leaf) | { field: string; op: 'exists' | 'missing' };
export type TemplateFilter = TemplateCondition | { all: TemplateFilter[] };
export type EdgeFilter = Leaf | { all: EdgeFilter[] };
export interface TemplateRelation {
  from: string;
  to: string;
  op: string;
  name?: string;
  direction?: 'either';
  value?: EdgeFilter;
  distance?: number;
  field?: string;
  to_field?: string;
  compare?: 'eq' | 'ne' | 'lt' | 'gt';
  ignore?: string;
}
export type TemplateQuantifier =
  | { kind: 'without'; pattern: TemplatePattern }
  | { kind: 'where'; pattern: TemplatePattern; have: TemplatePattern }
  | { kind: 'with'; alternatives: TemplatePattern[] };
export interface TemplateNode {
  id: string;
  type: string;
  where?: TemplateFilter;
  quantifiers?: TemplateQuantifier[];
}
export interface TemplatePattern {
  nodes: TemplateNode[];
  relations: TemplateRelation[];
}

const KEYWORDS = ['/where/', '/have/', '/without/', '/with/', '/or/', '/-/'];
const OP_START = '.#&|[]<>:=-';
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const GENERATED = /^_[0-9]+$/;
const INTEGER = /^-?[0-9]+$/;

const isSpace = (c: string) => /\s/.test(c);
const isWord = (c: string) => /[A-Za-z0-9_]/.test(c);

type Line =
  | { no: number; indent: number; kind: 'keyword'; word: string }
  | { no: number; indent: number; kind: 'relation'; from: string; op: string; to: string }
  | { no: number; indent: number; kind: 'lonely'; op: string }
  | { no: number; indent: number; kind: 'atom'; op?: string; atom: string; specs: string[] }
  | { no: number; indent: number; kind: 'features'; specs: string[] };

/** Split on unescaped white space; escapes stay in the tokens for the value parsers. */
function tokens(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\' && i + 1 < text.length) {
      current += c + text[++i];
    } else if (isSpace(c)) {
      if (current) out.push(current);
      current = '';
    } else {
      current += c;
    }
  }
  if (current) out.push(current);
  return out;
}

const isOp = (t: string) => OP_START.includes(t[0]!) && t !== '.' && t !== '..';
const isEndpoint = (t: string) => t === '..' || NAME.test(t);

function classify(raw: string, no: number): Line | null {
  let indent = 0;
  while (indent < raw.length && isSpace(raw[indent]!)) indent++;
  const text = raw.slice(indent);
  if (text === '' || text[0] === '%') return null;
  const trimmed = text.trimEnd();
  if (KEYWORDS.includes(trimmed)) return { no, indent, kind: 'keyword', word: trimmed };
  const t = tokens(text);
  if (t.length === 3 && isOp(t[1]!) && !isOp(t[0]!)) {
    if (!isEndpoint(t[0]!) || !isEndpoint(t[2]!)) fail(no, `Relation endpoints must be atom names or ..: ${trimmed}`);
    return { no, indent, kind: 'relation', from: t[0]!, op: t[1]!, to: t[2]! };
  }
  if (isOp(t[0]!)) {
    if (t.length === 1) return { no, indent, kind: 'lonely', op: t[0]! };
    return { no, indent, kind: 'atom', op: t[0]!, atom: t[1]!, specs: t.slice(2) };
  }
  if (!/[=#<>~*]/.test(t[0]!)) return { no, indent, kind: 'atom', atom: t[0]!, specs: t.slice(1) };
  return { no, indent, kind: 'features', specs: t };
}

function fail(no: number, message: string): never {
  invalid(`Template line ${no}: ${message}`);
}

// Values after = and #: escaped space, tab, newline, | and backslash.
function unescape(text: string) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === '\\' && next !== undefined && ' \\|tn'.includes(next)) {
      out += next === 't' ? '\t' : next === 'n' ? '\n' : next;
      i++;
    } else {
      out += c;
    }
  }
  return out;
}

// Regular expressions keep their escapes, except an escaped space.
const unescapeRegex = (text: string) => text.replaceAll('\\ ', ' ');

function alternatives(text: string): string[] {
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\' && i + 1 < text.length) {
      current += c + text[++i];
    } else if (c === '|') {
      out.push(current);
      current = '';
    } else {
      current += c;
    }
  }
  out.push(current);
  return out.map(unescape);
}

function typed(no: number, kind: Kind | undefined, value: string, what: string): Value {
  if (kind !== 'BIGINT') return value;
  const n = Number(value);
  if (!INTEGER.test(value) || !Number.isSafeInteger(n)) fail(no, `${what} needs an integer, not "${value}"`);
  return n;
}

/** The value part of a node or edge feature spec: `=a|b`, `#a|b`, `~re`, `<n`, `>n`. */
function leaves(no: number, spec: string, kind: Kind | undefined, what: string): Leaf[] {
  const op = spec[0];
  const rest = spec.slice(1);
  if ((op === '=' || op === '#') && rest !== '') {
    const values = alternatives(rest).map(v => typed(no, kind, v, what));
    if (op === '#') return values.map(value => ({ op: 'ne', value }));
    return [values.length === 1 ? { op: 'eq', value: values[0]! } : { op: 'in', value: values }];
  }
  if (op === '~' && rest !== '') {
    if (kind === 'BIGINT') fail(no, `${what} is an integer; regular expressions need text`);
    return [{ op: 'regex', value: unescapeRegex(rest) }];
  }
  if ((op === '<' || op === '>') && INTEGER.test(rest)) {
    if (kind === 'VARCHAR') fail(no, `${what} is text; < and > need integers`);
    return [{ op: op === '<' ? 'lt' : 'gt', value: typed(no, 'BIGINT', rest, what) }];
  }
  fail(no, `Unrecognized condition "${spec}" on ${what}`);
}

function condition(no: number, spec: string, type: string, profile: TemplateProfile): TemplateCondition[] {
  let i = 0;
  while (i < spec.length && isWord(spec[i]!)) i++;
  const field = spec.slice(0, i);
  const rest = spec.slice(i);
  if (!NAME.test(field)) fail(no, `Unrecognized feature condition "${spec}"`);
  if (rest === '') return [{ field, op: 'exists' }];
  if (rest === '#') return [{ field, op: 'missing' }];
  if (rest === '*') return [];
  const kind = profile.fields[type]?.[field];
  return leaves(no, rest, kind, field).map(l => ({ field, ...l }) as TemplateCondition);
}

function combine<T>(parts: T[]): T | { all: T[] } | undefined {
  return parts.length === 0 ? undefined : parts.length === 1 ? parts[0] : { all: parts };
}

const SLOT_OPS: Record<string, [string, boolean]> = {
  '=': ['same_node', false], '#': ['different_node', false], '==': ['same_slots', false],
  '##': ['different_slots', false], '&&': ['overlaps', false], '||': ['disjoint', false],
  '[[': ['contains', false], ']]': ['contains', true], '<<': ['precedes', false], '>>': ['precedes', true],
  '<:': ['immediately_precedes', false], ':>': ['immediately_precedes', true],
  '=:': ['same_first_slot', false], ':=': ['same_last_slot', false], '::': ['same_boundary', false],
  '<': ['canonical_precedes', false], '>': ['canonical_precedes', true],
};
// Proximity: `=k:` `:k=` `:k:` `<k:` `:k>` (k slots at most).
const NEAR: [RegExp, string, boolean][] = [
  [/^=([0-9]+):$/, 'same_first_slot', false], [/^:([0-9]+)=$/, 'same_last_slot', false],
  [/^:([0-9]+):$/, 'same_boundary', false], [/^<([0-9]+):$/, 'immediately_precedes', false],
  [/^:([0-9]+)>$/, 'immediately_precedes', true],
];

/** One relation token between two node IDs; `from` and `to` are in template order. */
function relation(no: number, op: string, from: string, to: string, profile: TemplateProfile): TemplateRelation {
  const plain = SLOT_OPS[op];
  if (plain) {
    const [name, swap] = plain;
    return swap ? { from: to, op: name, to: from } : { from, op: name, to };
  }
  for (const [re, name, swap] of NEAR) {
    const m = re.exec(op);
    if (!m) continue;
    const k = Number(m[1]);
    if (!Number.isSafeInteger(k)) fail(no, `Distance too large in ${op}`);
    const r: TemplateRelation = swap ? { from: to, op: name, to: from } : { from, op: name, to };
    if (k > 0) r.distance = k;
    return r;
  }
  if (op[0] === '.' && op.length > 2 && op.endsWith('.')) return comparison(no, op.slice(1, -1), from, to);
  const edge = /^([-<])([A-Za-z0-9_]+)(.*)([->])$/.exec(op);
  if (edge && !(edge[1] === '-' && edge[4] === '-')) {
    const [, start, name, spec, end] = edge as unknown as [string, string, string, string, string];
    const r: TemplateRelation = start === '<' && end === '-'
      ? { from: to, op: 'edge', to: from, name } : { from, op: 'edge', to, name };
    if (start === '<' && end === '>') r.direction = 'either';
    if (spec !== '' && spec !== '*') {
      const kind = profile.edges[name]?.kind;
      if (kind === 'link') fail(no, `Edge ${name} has no values`);
      const parts = leaves(no, spec, kind === 'integer' ? 'BIGINT' : kind === 'text' ? 'VARCHAR' : undefined, `edge ${name}`);
      r.value = combine(parts)!;
    }
    return r;
  }
  fail(no, `Unsupported relation "${op}"`);
}

// `.f.`, `.f=g.`, `.f#g.`, `.f<g.`, `.f>g.` and `.f~re~g.` (equal after removing what re matches).
function comparison(no: number, body: string, from: string, to: string): TemplateRelation {
  const tilde = body.indexOf('~');
  let field: string, other: string, compare: TemplateRelation['compare'] = 'eq', ignore: string | undefined;
  if (tilde >= 0) {
    const last = body.lastIndexOf('~');
    if (last === tilde) fail(no, `Unsupported feature comparison ".${body}."`);
    field = body.slice(0, tilde);
    other = body.slice(last + 1);
    ignore = body.slice(tilde + 1, last);
    if (ignore === '') fail(no, 'An empty regular expression in .f~re~g. changes nothing; use .f=g.');
  } else {
    const at = body.search(/[=#<>]/);
    if (at < 0) {
      field = other = body;
    } else {
      field = body.slice(0, at);
      other = body.slice(at + 1);
      compare = ({ '=': 'eq', '#': 'ne', '<': 'lt', '>': 'gt' } as const)[body[at] as '=' | '#' | '<' | '>'];
    }
  }
  if (!NAME.test(field) || !NAME.test(other)) fail(no, `Unsupported feature comparison ".${body}."`);
  const r: TemplateRelation = { from, op: 'feature', to, field, compare };
  if (other !== field) r.to_field = other;
  if (ignore !== undefined) r.ignore = ignore;
  return r;
}

interface Atom { id: string; type: string; name?: string; no: number; specs: string[]; quantifiers: TemplateQuantifier[] }
interface Frame { indent: number; atom: Atom }
interface Scope {
  pattern: TemplatePattern;
  atoms: Atom[];
  // Names visible in this scope: own atoms, the quantified atom (and `..`), names of a /where/ part.
  names: Map<string, Atom>;
  pending: { no: number; op: string; from: string; to: string }[];
}

class Parser {
  private next = 1;
  private at = 0;
  private readonly lines: Line[];
  private readonly profile: TemplateProfile;
  constructor(lines: Line[], profile: TemplateProfile) {
    this.lines = lines;
    this.profile = profile;
  }

  parse(): TemplatePattern {
    const scope = this.scope(new Map());
    this.body(scope, [], -1, 0);
    if (this.at < this.lines.length) {
      const line = this.lines[this.at]!;
      fail(line.no, line.kind === 'keyword' ? `${line.word} without an open quantifier at this indentation` : 'Unexpected line');
    }
    if (!scope.atoms.length) invalid('A template needs at least one atom');
    this.finish(scope);
    return scope.pattern;
  }

  private scope(names: Map<string, Atom>): Scope {
    return { pattern: { nodes: [], relations: [] }, atoms: [], names, pending: [] };
  }

  /**
   * Parse lines into `scope` until a keyword at `stop` (the enclosing quantifier's indentation).
   * `stack` holds open atoms by indentation; a quantifier body starts with the quantified atom on it.
   */
  private body(scope: Scope, stack: Frame[], stop: number, depth: number): Frame[] {
    let attach: Atom | undefined; // atom that may still take feature lines and quantifiers
    let features = false;
    while (this.at < this.lines.length) {
      const line = this.lines[this.at]!;
      if (stop >= 0 && line.indent < stop) fail(line.no, 'Quantifier templates must be indented at least as far as their keywords');
      if (line.kind === 'keyword') {
        if (line.indent === stop && ['/have/', '/or/', '/-/'].includes(line.word)) return stack;
        if (!['/without/', '/where/', '/with/'].includes(line.word)) fail(line.no, `${line.word} without an open quantifier at this indentation`);
        if (line.indent === stop) fail(line.no, 'Indent a quantifier inside a quantifier template deeper than the enclosing keywords');
        if (!attach || stack.at(-1)?.atom !== attach || stack.at(-1)!.indent !== line.indent) {
          fail(line.no, 'A quantifier must directly follow its atom, at the same indentation');
        }
        if (depth + 1 > limits.nesting) fail(line.no, `Quantifiers nest at most ${limits.nesting} deep`);
        this.quantifier(attach, line.indent, depth + 1);
        features = false;
        continue;
      }
      this.at++;
      if (line.kind === 'features') {
        if (!attach || !features) fail(line.no, 'A feature line must follow an atom or another feature line');
        attach.specs.push(...line.specs);
        continue;
      }
      attach = undefined;
      features = false;
      if (line.kind === 'relation') {
        scope.pending.push({ no: line.no, op: line.op, from: line.from, to: line.to });
        continue;
      }
      if (line.kind === 'lonely') {
        // `op` alone: the preceding atom at this indentation relates to its parent. Indentation
        // strictly increases along the stack, so that atom is the frame at this indentation.
        const i = stack.findIndex(f => f.indent === line.indent);
        if (i < 1) fail(line.no, 'A lone relation needs a preceding atom at its indentation inside a parent');
        scope.pattern.relations.push(relation(line.no, line.op, stack[i]!.atom.id, stack[i - 1]!.atom.id, this.profile));
        continue;
      }
      // Atom: pop deeper or equal frames; the last popped one at this indentation is the preceding sibling.
      let sibling: Atom | undefined;
      while (stack.length && stack.at(-1)!.indent >= line.indent) {
        const frame = stack.pop()!;
        if (frame.indent > line.indent && !stack.length) fail(line.no, 'Inconsistent indentation');
        if (frame.indent === line.indent) sibling ??= frame.atom;
        else if (stack.length && stack.at(-1)!.indent < line.indent) fail(line.no, 'Siblings must share their indentation');
      }
      const parent = stack.at(-1)?.atom;
      const atom = this.atom(scope, line);
      if (parent) scope.pattern.relations.push({ from: parent.id, op: 'contains', to: atom.id });
      if (line.op) {
        const before = sibling ?? parent ?? fail(line.no, `Nothing precedes ${line.op} to relate to`);
        scope.pattern.relations.push(relation(line.no, line.op, before.id, atom.id, this.profile));
      }
      stack.push({ indent: line.indent, atom });
      attach = atom;
      features = true;
    }
    if (stop >= 0) invalid('Unterminated quantifier: close it with /-/');
    return stack;
  }

  private atom(scope: Scope, line: Extract<Line, { kind: 'atom' }>): Atom {
    const colon = line.atom.indexOf(':');
    const name = colon >= 0 ? line.atom.slice(0, colon) : undefined;
    const type = colon >= 0 ? line.atom.slice(colon + 1) : line.atom;
    if (type === '.' || type === '..' || type === '') {
      fail(line.no, type === '..' ? '.. names the quantified atom in relations only' : 'Name the node type of every atom');
    }
    const reference = scope.names.get(type);
    if (reference && name !== undefined) fail(line.no, `${type} is already a name; write ${type} without a new name`);
    if (reference && Object.hasOwn(this.profile.fields, type)) fail(line.no, `${type} is both a name and a node type`);
    if (name !== undefined) {
      if (!NAME.test(name) || GENERATED.test(name)) fail(line.no, `Unsupported atom name "${name}"`);
      if (scope.names.has(name)) fail(line.no, `Duplicate name ${name}`);
    }
    const id = name ?? `_${this.next}`;
    this.next++;
    const atom: Atom = { id, type: reference ? reference.type : type, no: line.no, specs: [...line.specs], quantifiers: [] };
    if (name !== undefined) {
      atom.name = name;
      scope.names.set(name, atom);
    }
    scope.atoms.push(atom);
    // A reference atom `b f=v` is a new atom that is the same node as b.
    if (reference) scope.pattern.relations.push({ from: reference.id, op: 'same_node', to: id });
    return atom;
  }

  private quantifier(parent: Atom, indent: number, depth: number) {
    const open = this.lines[this.at]! as Extract<Line, { kind: 'keyword' }>;
    this.at++;
    const names = () => {
      const visible = new Map<string, Atom>([['..', parent]]);
      if (parent.name) visible.set(parent.name, parent);
      return visible;
    };
    // A /have/ part may only add relations between the /where/ atoms (and ..).
    const part = (visible: Map<string, Atom>, stack: Frame[], have = false) => {
      const inner = this.scope(visible);
      const after = this.body(inner, stack, indent, depth);
      // Context-Fabric ignores an empty quantifier template, which TF's formulas do not; refuse it.
      if (have ? !inner.atoms.length && !inner.pending.length : !inner.atoms.length) {
        fail(open.no, have ? 'Every /have/ template needs an atom or a relation' : `Every ${open.word} template needs an atom`);
      }
      return { inner, after };
    };
    const close = () => {
      const line = this.lines[this.at] as Extract<Line, { kind: 'keyword' }>;
      this.at++;
      return line.word;
    };
    const base = (): Frame[] => [{ indent, atom: parent }];
    let q: TemplateQuantifier;
    if (open.word === '/without/') {
      const { inner } = part(names(), base());
      if (close() !== '/-/') fail(open.no, '/without/ ends with /-/');
      this.finish(inner);
      q = { kind: 'without', pattern: inner.pattern };
    } else if (open.word === '/where/') {
      const where = part(names(), base());
      if (close() !== '/have/') fail(open.no, '/where/ needs /have/ before /-/');
      this.finish(where.inner);
      // /have/ continues the /where/ template: its atoms nest under /where/ atoms and see their names.
      const visible = names();
      for (const [k, v] of where.inner.names) if (k !== '..') visible.set(k, v);
      const have = part(visible, where.after, true);
      if (close() !== '/-/') fail(open.no, '/have/ ends with /-/');
      this.finish(have.inner);
      q = { kind: 'where', pattern: where.inner.pattern, have: have.inner.pattern };
    } else {
      const alternatives: TemplatePattern[] = [];
      for (;;) {
        const { inner } = part(names(), base());
        this.finish(inner);
        alternatives.push(inner.pattern);
        const word = close();
        if (word === '/-/') break;
        if (word !== '/or/') fail(open.no, '/with/ alternatives are separated by /or/ and end with /-/');
      }
      q = { kind: 'with', alternatives };
    }
    parent.quantifiers.push(q);
  }

  // Nodes are built last, once feature lines and quantifiers are known, with keys in one order.
  private finish(scope: Scope) {
    scope.pattern.nodes = scope.atoms.map(atom => {
      const node: TemplateNode = { id: atom.id, type: atom.type };
      const where = combine(atom.specs.flatMap(spec => condition(atom.no, spec, atom.type, this.profile)));
      if (where) node.where = where;
      if (atom.quantifiers.length) node.quantifiers = atom.quantifiers;
      return node;
    });
    for (const r of scope.pending) {
      const from = scope.names.get(r.from) ?? fail(r.no, `Relation with undefined name ${r.from}`);
      const to = scope.names.get(r.to) ?? fail(r.no, `Relation with undefined name ${r.to}`);
      scope.pattern.relations.push(relation(r.no, r.op, from.id, to.id, this.profile));
    }
  }
}

/**
 * Parse a Text-Fabric search template into a JSON pattern. Atoms keep their names as IDs; unnamed
 * atoms are `_1`, `_2`, … by their position in the template. Variable order is atom order.
 */
export function parseTemplate(template: string, profile: TemplateProfile): TemplatePattern {
  if (template.length > limits.template) invalid(`Templates are at most ${limits.template} characters`);
  const lines = template.split(/\r?\n/).flatMap((raw, i) => classify(raw, i + 1) ?? []);
  return new Parser(lines, profile).parse();
}
