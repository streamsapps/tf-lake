import model from './structural-graph.v2.json' with { type: 'json' };
import { column, edgeTargets, literal } from './profile.mjs';

// graph_input (and slot_input for the index) must expose the complete release, never a partition.
// `p` is the profile descriptor; `expect` optionally pins columns, required values and types.
export async function validateGraph(connection, p, expect = {}) {
  const rows = async sql => (await connection.runAndReadAll(sql)).getRows();
  const type = key => key === '$slot' ? p.slotType : key;
  const columns = { ...model.core, ...(expect.columns ?? {}) };
  for (const fields of Object.values(p.fields)) {
    for (const [key, kind] of Object.entries(fields)) {
      if (Object.hasOwn(columns, key) && columns[key] !== kind) throw new Error(`${key}: declared ${kind} and ${columns[key]}`);
      columns[key] = kind;
    }
  }
  for (const [key, edge] of Object.entries(p.edges)) columns[key] = model.edgeTypes[edge.kind];
  const actual = new Map((await rows('DESCRIBE graph_input')).map(([key, kind]) => [key, kind]));
  for (const [key, kind] of Object.entries(columns)) {
    if (actual.get(key) !== kind) throw new Error(`${key}: expected ${kind}, got ${actual.get(key) ?? 'missing'}`);
  }
  for (const [key, kind] of actual) {
    if (!Object.hasOwn(columns, key) && (key.startsWith('__tf_') || !model.featureTypes.includes(kind))) {
      throw new Error(`Undeclared structural column: ${key} ${kind}`);
    }
  }

  const types = Object.keys(p.fields);
  if (expect.types && JSON.stringify(expect.types.map(type).sort()) !== JSON.stringify([...types].sort())) {
    throw new Error(`Node types ${types} differ from ${expect.types.map(type)}`);
  }
  const slot = literal(p.slotType);
  const [[n, unique, first, last, slots, observed]] = await rows(`
    SELECT count(*), count(DISTINCT __tf_node), min(__tf_node), max(__tf_node),
           countif(__tf_otype = ${slot}), count(DISTINCT __tf_otype)
    FROM graph_input`);
  if (n !== unique || first !== 1n || last !== n || !slots || observed !== BigInt(types.length)) {
    throw new Error(`Invalid node domain: rows=${n}, unique=${unique}, range=${first}..${last}, slots=${slots}, types=${observed}`);
  }
  const check = async (label, sql) => {
    const failures = await rows(`${sql} LIMIT 1`);
    if (failures.length) throw new Error(`${p.profile}: ${label} at node ${failures[0][0]}`);
  };
  const required = Object.entries(expect.requiredValues ?? {}).map(([key, fields]) =>
    `(__tf_otype = ${literal(type(key))} AND (${fields.map(f => `${column(f)} IS NULL`).join(' OR ')}))`);
  await check('Invalid type, required value or slot set', `
    SELECT __tf_node FROM graph_input
    WHERE __tf_otype IS NULL OR __tf_otype NOT IN (${types.map(literal).join(', ')})
       OR (__tf_node <= ${slots}) <> (__tf_otype = ${slot})
       OR (__tf_node <= ${slots} AND __tf_slots IS DISTINCT FROM [__tf_node])
       OR __tf_slots IS NULL OR len(__tf_slots) = 0
       OR __tf_slots <> list_sort(list_distinct(__tf_slots))
       OR __tf_slot_count IS DISTINCT FROM len(__tf_slots)
       OR __tf_first_slot IS DISTINCT FROM list_min(__tf_slots)
       OR __tf_last_slot IS DISTINCT FROM list_max(__tf_slots)
       OR __tf_first_slot < 1 OR __tf_last_slot > ${slots}
       ${required.map(r => `OR ${r}`).join(' ')}`);
  for (const [t, fields] of Object.entries(p.fields)) {
    const missing = Object.keys(fields).filter(f => f !== '__tf_node' && f !== '__tf_slot_count');
    if (!missing.length) continue;
    const [[present]] = await rows(`SELECT count(*) FROM graph_input WHERE __tf_otype = ${literal(t)}
      AND (${missing.map(f => `${column(f)} IS NOT NULL`).join(' OR ')})`);
    if (!present) throw new Error(`${p.profile}: ${t} declares fields that never have a value`);
  }

  // Certify equality keys: every node of the type and each of its slots share the value.
  // Aliases use the reserved __tf_ prefix so they never collide with a corpus feature.
  for (const [t, keys] of Object.entries(p.keys)) {
    if (t === p.slotType) continue;
    await check(`${t} and a member slot disagree on ${keys}`, `
      WITH members AS (SELECT __tf_node AS __tf_source, ${keys.map((k, i) => `${column(k)} AS __tf_key${i}`).join(', ')},
        unnest(__tf_slots) AS __tf_member FROM graph_input WHERE __tf_otype = ${literal(t)})
      SELECT m.__tf_source FROM members m JOIN graph_input s ON m.__tf_member = s.__tf_node
      WHERE ${keys.map((k, i) => `m.__tf_key${i} IS NULL OR m.__tf_key${i} IS DISTINCT FROM s.${column(k)}`).join(' OR ')}`);
  }
  for (const [key, edge] of Object.entries(p.edges)) {
    const targets = edgeTargets(key, edge.kind);
    const sources = [...new Set(edge.pairs.map(([from]) => from))];
    const pairs = edge.pairs.map(([a, b]) => literal(`${a}\u001f${b}`));
    await check(`Invalid ${key} source, null target or duplicate`, `
      SELECT __tf_node FROM graph_input WHERE len(${column(key)}) > 0 AND
        (__tf_otype NOT IN (${sources.map(literal).join(', ')}) OR len(${column(key)}) <> len(list_distinct(${targets})))`);
    const parent = key === p.parent;
    await check(`Invalid ${key} endpoint`, `
      WITH links AS (
        SELECT __tf_node AS __tf_source, __tf_otype AS __tf_source_type, __tf_slots AS __tf_source_slots,
          unnest(${targets}) AS __tf_dest FROM graph_input WHERE len(${column(key)}) > 0
      )
      SELECT l.__tf_source FROM links l LEFT JOIN graph_input d ON d.__tf_node = l.__tf_dest
      WHERE d.__tf_otype IS NULL OR l.__tf_source_type || chr(31) || d.__tf_otype NOT IN (${pairs.join(', ')})
        ${parent ? 'OR l.__tf_source = l.__tf_dest OR NOT list_has_all(l.__tf_source_slots, d.__tf_slots)' : ''}`);
  }
  return { contract: model.contract, profile: p.profile, nodes: String(n), slots: String(slots) };
}

// slot_input is the published slot index of the same release.
export async function validateIndex(connection, p) {
  const rows = async sql => (await connection.runAndReadAll(sql)).getRows();
  const columns = { ...model.index };
  p.sections.forEach((s, i) => { columns[model.sectionColumns[i]] = s.kind; });
  const actual = (await rows('DESCRIBE slot_input')).map(([key, kind]) => [key, kind]);
  if (JSON.stringify(actual) !== JSON.stringify(Object.entries(columns))) {
    throw new Error(`${p.profile}: slot index columns ${JSON.stringify(actual)}`);
  }
  const [[n, unique, first, last, sectioned, texted, slots]] = await rows(`
    SELECT count(*), count(DISTINCT slot), min(slot), max(slot), count(section), count(text_node),
      (SELECT count(*) FROM graph_input WHERE __tf_otype = ${literal(p.slotType)}) FROM slot_input`);
  if (n !== slots || unique !== n || first !== 1n || last !== n || (p.sections.length && sectioned !== n) || !texted) {
    throw new Error(`${p.profile}: slot index rows=${n}, unique=${unique}, range=${first}..${last}, sections=${sectioned}, text=${texted}`);
  }
  // A certified slot key that is also a section feature must equal the slot's section heading.
  const keyed = p.sections.map((s, i) => [s.feature, `s${i + 1}`]).filter(([f]) => p.keys[p.slotType]?.includes(f));
  if (keyed.length) {
    const failures = await rows(`SELECT slot FROM slot_input i JOIN graph_input g ON g.__tf_node = i.slot
      WHERE ${keyed.map(([f, s]) => `g.${column(f)} IS DISTINCT FROM i.${s}`).join(' OR ')} LIMIT 1`);
    if (failures.length) throw new Error(`${p.profile}: slot ${failures[0][0]} disagrees with its section`);
  }
}
