import { createHash } from 'node:crypto';
import type { DuckDBConnection } from '@duckdb/node-api';
import model from '../graph/structural-graph.v2.json' with { type: 'json' };
import hebrewProfile from '../graph/profiles/hebrew.json' with { type: 'json' };
import greekProfile from '../graph/profiles/greek.json' with { type: 'json' };
import { SearchError, type Profile } from './contract.ts';
import { Engine } from './engine.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const unavailable = (message: string) => new SearchError('version_unavailable', message);
const overrides = { hebrew: hebrewProfile, greek: greekProfile };
type Corpus = keyof typeof overrides;

async function discover(c: DuckDBConnection, corpus: Corpus, snapshot: string, key: string): Promise<Profile> {
  const o = overrides[corpus];
  const slotType = o.slotType;
  const endpoint = (type: string) => type === '$slot' ? slotType : type;
  const relation = o.relation;
  const source = `nuberea.${relation} AT (VERSION => ${snapshot})`;
  const schema = await c.runAndReadAll(`DESCRIBE SELECT * FROM ${source}`);
  const columns = new Map(schema.getRows().map(([name, type]) => [String(name), String(type)]));
  const required: Record<string, string> = { ...model.core, ...o.expect.columns };
  for (const [name, type] of Object.entries(required)) {
    if (columns.get(name) !== type) throw unavailable(`${relation}: expected ${name} ${type}`);
  }
  const edgeTypes: Record<string, string> = model.edgeTypes;
  const edges: Profile['edges'] = {};
  for (const [name, edge] of Object.entries(o.expect.edges)) {
    const kind = edge.kind;
    if (kind !== 'text' && kind !== 'link' && kind !== 'integer') throw unavailable(`Unknown edge kind ${kind}`);
    if (columns.get(name) !== edgeTypes[kind]) throw unavailable(`${relation}: incompatible edge ${name}`);
    edges[name] = { kind, pairs: edge.pairs.map(([from, to]) => [endpoint(from!), endpoint(to!)] as [string, string]) };
  }

  // Scan only the node type on startup. Never expose arbitrary additional lake columns.
  const counts = await c.runAndReadAll(`SELECT __tf_otype, count(*) FROM ${source} GROUP BY 1`);
  const allowed: Record<string, string[]> = Object.fromEntries(
    Object.entries(o.fields).map(([type, names]) => [endpoint(type), names]));
  const fields: Profile['fields'] = {};
  let nodes = 0n, slots = 0n;
  for (const [type, count] of counts.getRows()) {
    if (typeof type !== 'string' || typeof count !== 'bigint') throw unavailable(`${relation}: invalid node types`);
    nodes += count;
    if (type === slotType) slots = count;
    if (!Object.hasOwn(allowed, type)) throw unavailable(`${relation}: unknown node type ${type}`);
    const features: Profile['fields'][string] = {};
    for (const name of ['__tf_node', '__tf_slot_count', ...allowed[type]!]) {
      const kind = columns.get(name);
      if (kind === 'VARCHAR' || kind === 'BIGINT') features[name] = kind;
    }
    fields[type] = features;
  }
  if (!slots || !fields.wg) throw unavailable(`${relation}: missing slots or groups`);
  const { sectionTypes, sectionFeatures, format, template } = o.otext;
  return {
    profile: corpus, contract: model.contract as Profile['contract'], dataset: o.dataset,
    version: digest(`${key}:${relation}`).slice(0, 40),
    licence: o.licence, commercial: o.commercial, attribution: o.attribution,
    relation, nodes: String(nodes), slots: String(slots),
    // No slot index table in the shared lake: slot rows carry the sections and the text.
    index: null, slotType,
    sections: sectionTypes.map((type, i) => {
      const feature = sectionFeatures[i]!;
      const kind = columns.get(feature);
      if (kind !== 'VARCHAR' && kind !== 'BIGINT') throw unavailable(`${relation}: invalid section ${feature}`);
      return { type, feature, kind };
    }),
    text: { type: slotType, format, template },
    parent: o.parent,
    keys: Object.fromEntries(Object.entries(o.keys).map(([type, k]) => [endpoint(type), k])),
    fields, edges, excluded: [],
  };
}

export async function openShared(connect: () => Promise<DuckDBConnection>) {
  const c = await connect();
  try {
    const attached = await c.runAndReadAll(`SELECT 1 FROM duckdb_databases()
      WHERE database_name = 'nuberea' AND type = 'ducklake' AND readonly`);
    if (!attached.currentRowCount) throw unavailable('Expected a read-only nuberea DuckLake attachment');
    const current = await c.runAndReadAll(`SELECT snapshot_id, epoch_us(snapshot_time)
      FROM nuberea.snapshots() WHERE snapshot_id > 0 ORDER BY snapshot_id DESC LIMIT 1`);
    const [id, time] = current.getRows()[0] ?? [];
    if (typeof id !== 'bigint' || typeof time !== 'bigint') throw unavailable('No published DuckLake snapshot');
    const snapshot = String(id);
    const identities = await c.runAndReadAll(`SELECT table_name, table_uuid::VARCHAR FROM ducklake_table_info('nuberea')
      WHERE table_name IN ('macula_hebrew', 'macula_sblgnt') ORDER BY 1, 2`);
    const key = digest(JSON.stringify([model.contract, snapshot, String(time), identities.getRows()]));
    const hebrew = await discover(c, 'hebrew', snapshot, key);
    const greek = await discover(c, 'greek', snapshot, key);
    return new Engine({ connect }, { key, snapshot, profiles: { hebrew, greek } });
  } finally {
    c.closeSync();
  }
}
