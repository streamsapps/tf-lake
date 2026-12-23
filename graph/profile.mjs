// Build a structural-graph/2 profile descriptor from a Text-Fabric projection and its override file.
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import model from './structural-graph.v2.json' with { type: 'json' };

export const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const corpusName = /^[a-z][a-z0-9_]{0,31}$/;
const tableName = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;
const hex = (n) => new RegExp(`^[0-9a-f]{${n}}$`);
export const literal = value => `'${String(value).replaceAll("'", "''")}'`;
export const column = name => {
  if (!identifier.test(name)) throw new Error(`Not a feature identifier: ${name}`);
  return `"${name}"`;
};
const dir = fileURLToPath(new URL('./profiles/', import.meta.url));

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export async function availableProfiles() {
  return (await readdir(dir)).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort();
}

// Keep override files small: only what the Parquet cannot tell us.
export async function loadOverride(name) {
  check(corpusName.test(name), `Invalid profile name ${name}`);
  const o = JSON.parse(await readFile(join(dir, `${name}.json`), 'utf8'));
  check(o.profile === name, `${name}.json declares profile ${o.profile}`);
  check(hex(40).test(o.version) && hex(64).test(o.sha256), `${name}: pin version and sha256`);
  check(tableName.test(o.relation), `${name}: invalid relation ${o.relation}`);
  for (const key of ['dataset', 'licence', 'attribution']) check(typeof o[key] === 'string' && o[key], `${name}: missing ${key}`);
  check(typeof o.commercial === 'boolean', `${name}: state whether commercial use is licensed`);
  check(o.otext === 'meta.json' || (o.otext && typeof o.otext.template === 'string'), `${name}: otext must be meta.json or a template`);
  return o;
}

export function sourcePath(o) {
  const hub = process.env.HF_HUB_CACHE ?? join(process.env.HF_HOME ?? join(homedir(), '.cache/huggingface'), 'hub');
  return process.env[`${o.profile.toUpperCase()}_PARQUET`] ??
    join(hub, `datasets--NuBerea--${o.dataset}`, 'snapshots', o.version, 'tf-projection/parquet/corpus.parquet');
}

// Text-Fabric format template: literal text and {a/b} feature alternatives (first with a value).
export function parseTemplate(template) {
  const parts = [];
  const pattern = /\{([^{}]*)\}/g;
  let at = 0;
  for (const match of template.matchAll(pattern)) {
    if (match.index > at) parts.push(template.slice(at, match.index));
    const fields = match[1].split('/');
    check(fields.every(f => identifier.test(f)), `Unsupported template field in ${template}`);
    parts.push(fields);
    at = match.index + match[0].length;
  }
  if (at < template.length) parts.push(template.slice(at));
  check(parts.some(Array.isArray), `Template has no features: ${template}`);
  return parts;
}

export function templateSql(template, prefix = '') {
  return `concat(${parseTemplate(template).map(part => Array.isArray(part)
    ? `coalesce(${part.map(f => `${prefix}${column(f)}::VARCHAR`).join(', ')}, '')`
    : literal(part)).join(', ')})`;
}

const edgeKinds = Object.fromEntries(Object.entries(model.edgeTypes).map(([kind, type]) => [type, kind]));
const targets = (name, kind) => kind === 'link' ? column(name) : `list_transform(${column(name)}, lambda e: e.target)`;
export const edgeTargets = targets;

async function otextOf(o, file) {
  if (o.otext !== 'meta.json') return o.otext;
  const meta = JSON.parse(await readFile(join(dirname(dirname(file)), 'meta.json'), 'utf8'));
  const m = meta.otext?.metadata ?? {};
  const split = v => (v ?? '').split(',').filter(Boolean);
  return {
    sectionTypes: split(m.sectionTypes), sectionFeatures: split(m.sectionFeatures),
    format: 'text-orig-full', template: m['fmt:text-orig-full'], source: 'tf-projection/meta.json',
  };
}

// Columns that are not feature identifiers (for example book@en, omap@c-2021) are not published.
export function excludedColumns(schema, o) {
  const extra = new Set(o.exclude ?? []);
  return schema.filter(([name, type]) => extra.has(name) || !identifier.test(name) ||
    !(Object.hasOwn(model.core, name) || model.featureTypes.includes(type) || Object.hasOwn(edgeKinds, type)))
    .map(([name]) => name);
}

// graph_input holds the complete projection without excluded columns.
export async function inferProfile(c, o, file, excluded) {
  const rows = async (sql, params) => (await c.runAndReadAll(sql, params)).getRows();
  const schema = new Map((await rows('DESCRIBE graph_input')).map(([k, t]) => [k, t]));
  for (const [key, type] of Object.entries(model.core)) check(schema.get(key) === type, `${o.profile}: ${key} must be ${type}`);
  const [[slotType]] = await rows('SELECT __tf_otype FROM graph_input WHERE __tf_node = 1');
  check(typeof slotType === 'string', `${o.profile}: node 1 has no type`);
  check(!o.slotType || o.slotType === slotType, `${o.profile}: slot type is ${slotType}, not ${o.slotType}`);
  const types = (await rows('SELECT DISTINCT __tf_otype FROM graph_input ORDER BY 1')).map(([t]) => t);
  const type = t => t === '$slot' ? slotType : t;

  const allowed = o.fields ? new Map(Object.entries(o.fields).map(([t, names]) => [type(t), new Set(names)])) : null;
  const include = allowed ? new Set([...allowed.values()].flatMap(names => [...names])) : null;
  const scalar = [...schema].filter(([k, t]) => model.featureTypes.includes(t) &&
    (k === '__tf_node' || k === '__tf_slot_count' || (!k.startsWith('__tf_') && (!include || include.has(k)))));
  const coverage = await rows(`SELECT __tf_otype, ${scalar.map(([k]) => `count(${column(k)})`).join(', ')}
    FROM graph_input GROUP BY 1 ORDER BY 1`);
  const fields = Object.fromEntries(coverage.map(([kind, ...present]) => {
    check(!allowed || allowed.has(kind), `${o.profile}: unknown node type ${kind}`);
    return [kind, Object.fromEntries(scalar.filter(([k], i) => present[i] > 0n &&
      (!allowed || k.startsWith('__tf_') || allowed.get(kind).has(k))))];
  }));

  const edges = {};
  const empty = [];
  for (const [name, t] of schema) {
    const kind = edgeKinds[t];
    if (!kind || Object.hasOwn(model.core, name)) continue;
    const pairs = await rows(`SELECT DISTINCT l.__tf_kind, d.__tf_otype FROM (
        SELECT __tf_otype __tf_kind, unnest(${targets(name, kind)}) __tf_target FROM graph_input WHERE len(${column(name)}) > 0
      ) l JOIN graph_input d ON d.__tf_node = l.__tf_target ORDER BY 1, 2`);
    if (pairs.length) edges[name] = { kind, pairs };
    else empty.push(name);
  }
  for (const [name, e] of Object.entries(o.expect?.edges ?? {})) {
    check(edges[name]?.kind === e.kind, `${o.profile}: expected ${e.kind} edge ${name}`);
    check(JSON.stringify(edges[name].pairs) === JSON.stringify(e.pairs.map(([from, to]) => [type(from), type(to)]).sort()),
      `${o.profile}: ${name} links ${JSON.stringify(edges[name].pairs)}`);
  }
  const parent = o.parent ?? null;
  check(parent === null || edges[parent]?.kind === 'link', `${o.profile}: parent edge ${parent} is not a link edge`);

  const otext = await otextOf(o, file);
  check(otext.sectionTypes.length === otext.sectionFeatures.length && otext.sectionTypes.length <= 3,
    `${o.profile}: at most three section levels, one feature each`);
  const sections = otext.sectionTypes.map((t, i) => {
    const feature = otext.sectionFeatures[i];
    check(fields[t]?.[feature], `${o.profile}: section ${t} has no ${feature}`);
    return { type: t, feature, kind: fields[t][feature] };
  });
  const features = parseTemplate(otext.template).filter(Array.isArray).flat();
  for (const f of features) check(model.featureTypes.includes(schema.get(f)), `${o.profile}: template feature ${f} is missing`);
  // Text-Fabric formats are typed: use the slot type when it carries the template features.
  const textType = otext.type ?? (features.some(f => fields[slotType]?.[f]) ? slotType
    : types.find(t => features.every(f => fields[t]?.[f])));
  check(textType && types.includes(textType), `${o.profile}: no node type carries ${otext.template}`);

  const keys = {};
  for (const [k, list] of Object.entries(o.keys ?? {})) {
    const t = type(k);
    for (const f of list) check(fields[t]?.[f], `${o.profile}: certified key ${f} is not a field of ${t}`);
    keys[t] = list;
  }
  return {
    profile: o.profile, contract: model.contract, dataset: o.dataset, version: o.version, sha256: o.sha256,
    licence: o.licence, commercial: o.commercial, attribution: o.attribution,
    relation: o.relation, index: `${o.relation}_slots`, slotType,
    sections, text: { type: textType, format: otext.format ?? 'text-orig-full', template: otext.template },
    parent, keys, fields, edges, excluded: [...excluded, ...empty].sort(),
  };
}

// One row per slot: section heading, lowest section node and the text node it renders in.
export function indexSql(p, source = 'graph_input') {
  const levels = p.sections.map((s, i) => `l${i + 1} AS (SELECT __tf_node n${i + 1}, ${column(s.feature)} s${i + 1},
      unnest(__tf_slots) slot FROM ${source} WHERE __tf_otype = ${literal(s.type)})`);
  const text = `t AS (SELECT __tf_node text_node, __tf_first_slot text_first, __tf_last_slot text_last,
      ${templateSql(p.text.template)} text, unnest(__tf_slots) slot FROM ${source} WHERE __tf_otype = ${literal(p.text.type)})`;
  const v = i => `s${i}::VARCHAR`;
  const ref = [null, v(1), `concat_ws(' ', ${v(1)}, ${v(2)})`,
    `concat_ws(' ', ${v(1)}, nullif(concat_ws(':', ${v(2)}, ${v(3)}), ''))`][p.sections.length];
  const n = p.sections.length;
  return `WITH slots AS (SELECT __tf_node slot FROM ${source} WHERE __tf_otype = ${literal(p.slotType)}),
    ${[...levels, text].join(',\n    ')}
    SELECT slot, ${n ? `n${n}` : 'NULL::BIGINT'} AS section, ${ref ? `nullif(${ref}, '')` : 'NULL::VARCHAR'} AS ref,
      text_node, text_first, text_last, text${p.sections.map((_, i) => `, s${i + 1}`).join('')}
    FROM slots ${p.sections.map((_, i) => `LEFT JOIN l${i + 1} USING (slot) `).join('')}LEFT JOIN t USING (slot)
    ORDER BY slot`;
}
