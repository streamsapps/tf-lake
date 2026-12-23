import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { z } from 'zod';
import { compile, derivedIndex, pruneKey, usesRegex } from './compiler.ts';
import {
  fieldFor, fieldsFor, filterOps, invalid, limits, operators, patternSchema, releaseSchema, SearchError, unavailable,
  type Describe, type Profile, type Release, type Search,
} from './contract.ts';
import { parseTemplate } from './template.ts';

/** A Text-Fabric template as a JSON pattern, held to the same limits. */
export function fromTemplate(template: string, p: Profile) {
  const parsed = patternSchema.safeParse(parseTemplate(template, p));
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    invalid(`Template exceeds the pattern limits at ${issue.path.join('.')}: ${issue.message}`);
  }
  return parsed.data;
}

export interface EngineOptions {
  /** Serve profiles whose licence excludes commercial use (for example CC BY-NC 4.0). Default false. */
  nonCommercial?: boolean;
}

export async function openLocal(root?: URL, options: EngineOptions = {}) {
  const { db, release } = await openCatalog(root);
  return new Engine(db, release, options);
}

export async function openCatalog(root = new URL('../data/', import.meta.url)) {
  const raw: unknown = JSON.parse(await readFile(new URL('active.json', root), 'utf8'));
  const release = releaseSchema.parse(raw);
  const catalog = new URL(`${release.key}/catalog.duckdb`, root);
  const db = await DuckDBInstance.create(':memory:', { threads: '4', memory_limit: '1GB', max_temp_directory_size: '512MB' });
  try {
    const c = await db.connect();
    try {
      await c.run('LOAD ducklake');
      const path = fileURLToPath(catalog).replaceAll("'", "''");
      await c.run(`ATTACH 'ducklake:${path}' AS nuberea (READ_ONLY, AUTOMATIC_MIGRATION FALSE)`);
      const snapshots = await c.runAndReadAll('SELECT snapshot_id FROM nuberea.snapshots() WHERE snapshot_id = ?', [BigInt(release.snapshot)]);
      if (!snapshots.currentRowCount) throw new SearchError('version_unavailable', 'Pinned snapshot not retained');
      const check = await c.runAndReadAll(`SELECT catalog_key, descriptor_digest FROM nuberea.main.release AT (VERSION => ${release.snapshot})`);
      // Verify the published descriptor before parsing can reorder object keys.
      const { profiles } = z.object({ profiles: z.unknown() }).parse(raw);
      const digest = createHash('sha256').update(JSON.stringify(profiles)).digest('hex');
      if (check.currentRowCount !== 1 || check.value(0, 0) !== release.key || check.value(1, 0) !== digest) {
        throw new SearchError('version_unavailable', 'Catalog and descriptor do not match');
      }
    } finally {
      c.closeSync();
    }
    return { db, release };
  } catch (error) {
    db.closeSync();
    throw error;
  }
}

// Reserved __tf_ names: features may be called id, kind or slots.
const evidenceSchema = z.object({
  __tf_node: z.string(), __tf_otype: z.string(), __tf_slots: z.array(z.string()),
}).catchall(z.unknown());
const slotSchema = z.object({
  slot: z.string(), ref: z.string().nullable(), text_node: z.string().nullable(),
  text_first: z.string().nullable(), text_last: z.string().nullable(), text: z.string().nullable(),
});

const placeholders = (ids: Set<string>) => [...ids].map(() => '?').join(',');
const tooBig = () => new SearchError('budget_exceeded', 'Evidence exceeds page budget; use a smaller unit, limit or count');
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

type Prune = { feature: string; values: (string | bigint)[] } | null;

async function hydrate(c: DuckDBConnection, source: string, index: string, p: Profile,
  ids: Set<string>, units: Set<string>, types: Set<string>, prune: Prune) {
  const fields = new Set([...types].flatMap(t => Object.keys(fieldsFor(p, t))));
  // Restrict reads to the partitions of the page's own prune-key values (the first section level).
  const values = prune?.values ?? [];
  const list = values.map(() => '?').join(',');
  const filter = prune ? `"${prune.feature}" IN (${list}) AND ` : '';
  const evidence = await c.runAndReadAll(`SELECT __tf_node, __tf_otype, __tf_slots,
    ${[...fields].filter(f => f !== '__tf_node').map(f => `"${f}"`).join(', ')} FROM ${source}
    WHERE ${filter}__tf_node IN (${placeholders(ids)})`, [...values, ...[...ids].map(BigInt)]);
  const byId = new Map(evidence.getRowObjectsJson().map(row => {
    // `__tf_node` may also be a listed field; keep it in `values`.
    const values = evidenceSchema.parse(row);
    const { __tf_node: id, __tf_otype: kind, __tf_slots: slots } = values;
    const features = Object.fromEntries(Object.keys(fieldsFor(p, kind)).map(key => [key, values[key]]));
    return [id, { id, type: kind, slots, features }];
  }));
  if (byId.size !== ids.size) throw new Error('Incomplete node evidence from pinned release');
  // The slot index carries each slot's section heading and the text node it renders in.
  const located = await c.runAndReadAll(`SELECT slot, ref, text_node, text_first, text_last, text
    FROM ${index} WHERE ${prune ? `s1 IN (${list}) AND ` : ''}slot IN (
      SELECT unnest(__tf_slots) FROM ${source} WHERE ${filter}__tf_node IN (${placeholders(units)})
    )`, [...values, ...values, ...[...units].map(BigInt)]);
  const leaves = new Map(located.getRowObjectsJson().map(row => {
    const leaf = slotSchema.parse(row);
    return [leaf.slot, leaf];
  }));
  function context(id: string, text: boolean) {
    const refs = new Set<string>();
    const pieces: string[] = [];
    let rendered: string | undefined;
    let previous: bigint | undefined;
    for (const slot of byId.get(id)!.slots) {
      const t = leaves.get(slot);
      if (!t) throw new Error(`Missing slot ${slot} in evidence`);
      if (t.ref !== null) refs.add(t.ref);
      // Render each text node once, in slot order; mark gaps between non-adjacent nodes.
      if (!text || t.text_node === null || t.text_node === rendered) continue;
      if (previous !== undefined && BigInt(t.text_first!) !== previous + 1n) pieces.push(' […] ');
      pieces.push(t.text ?? '');
      rendered = t.text_node;
      previous = BigInt(t.text_last!);
    }
    return { refs: [...refs], ...(text ? { text: pieces.join('').trimEnd() } : {}) };
  }
  return { byId, context };
}

// A host's shared instance supplies connections only; the engine never closes it.
type Reader = Pick<DuckDBInstance, 'connect'> & Partial<Pick<DuckDBInstance, 'closeSync'>>;

export class Engine {
  private readonly db: Reader;
  private readonly release: Release;
  private readonly options: EngineOptions;
  private active = 0;
  private readonly waiting = new Set<() => void>();

  constructor(db: Reader, release: Release, options: EngineOptions = {}) {
    this.db = db;
    this.release = release;
    this.options = options;
  }

  close() { this.db.closeSync?.(); }

  private source(p: Profile) {
    return `nuberea.${p.relation} AT (VERSION => ${this.release.snapshot})`;
  }

  private slots(p: Profile) {
    return p.index ? `nuberea.${p.index} AT (VERSION => ${this.release.snapshot})` : derivedIndex(p, this.source(p));
  }

  // Non-commercial profiles stay hidden unless this server was opened for non-commercial use.
  private visible() {
    return Object.values(this.release.profiles).filter(p => p.commercial || this.options.nonCommercial === true);
  }

  private profile(corpus: string) {
    return this.visible().find(p => p.profile === corpus) ?? unavailable(corpus);
  }

  private async acquire(stop: AbortSignal) {
    stop.throwIfAborted();
    if (this.active < limits.concurrent) {
      this.active++;
      return;
    }
    if (this.waiting.size >= limits.queued) throw new SearchError('budget_exceeded', 'Search queue full; retry later');
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        this.waiting.delete(start);
        reject(stop.reason);
      };
      const start = () => {
        this.waiting.delete(start);
        stop.removeEventListener('abort', cancel);
        resolve();
      };
      this.waiting.add(start);
      stop.addEventListener('abort', cancel, { once: true });
    });
  }

  private async execute<T>(signal: AbortSignal | undefined, fn: (c: DuckDBConnection) => Promise<T>) {
    const deadline = AbortSignal.timeout(limits.timeout_ms);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let acquired = false;
    try {
      await this.acquire(stop);
      acquired = true;
      stop.throwIfAborted();
      const c = await this.db.connect();
      const interrupt = () => c.interrupt();
      stop.addEventListener('abort', interrupt, { once: true });
      try {
        stop.throwIfAborted();
        const result = await fn(c);
        stop.throwIfAborted();
        return result;
      } finally {
        stop.removeEventListener('abort', interrupt);
        c.closeSync();
      }
    } catch (error) {
      if (stop.aborted) throw new SearchError(deadline.aborted ? 'timeout' : 'cancelled', 'Search interrupted; no partial result');
      if (error instanceof Error && error.message.startsWith('Out of Memory Error:')) {
        throw new SearchError('budget_exceeded', 'Query exceeded local memory budget; narrow the pattern');
      }
      throw error;
    } finally {
      if (acquired) {
        // Transfer the permit directly so new requests cannot jump the queue.
        const next = this.waiting.values().next().value;
        if (next) next();
        else this.active--;
      }
    }
  }

  async describe(args: Describe, signal?: AbortSignal) {
    const { snapshot } = this.release;
    if (!args.corpus) {
      if (args.type || args.field) invalid('Field discovery requires a corpus');
      return { snapshot, corpora: this.visible().map(({ profile, version, slotType, licence, attribution }) =>
        ({ corpus: profile, version, slotType, licence, attribution })) };
    }
    const p = this.profile(args.corpus);
    const info = { corpus: p.profile, version: p.version, snapshot, licence: p.licence, attribution: p.attribution };
    if (args.field) {
      if (!args.type) invalid('Field discovery requires a node type');
      fieldFor(p, args.type, args.field);
      const { type, field } = args;
      return this.execute(signal, async c => {
        const result = await c.runAndReadAll(`SELECT "${field}" AS feature_value, count(*) AS frequency
          FROM ${this.source(p)} WHERE __tf_otype = ? AND "${field}" IS NOT NULL
          GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT ?`, [type, args.limit]);
        return { ...info, type, field, values: result.getRowObjectsJson() };
      });
    }
    const fields = args.type ? { [args.type]: fieldsFor(p, args.type) } : p.fields;
    return {
      ...info, dataset: p.dataset, contract: p.contract, nodes: p.nodes, slots: p.slots,
      slotType: p.slotType, sections: p.sections, parent: p.parent, fields, edges: p.edges,
      operators: [...operators, 'edge', 'feature'], filters: filterOps, limits,
    };
  }

  async search(input: Search, signal?: AbortSignal) {
    const p = this.profile(input.corpus);
    if (input.version !== p.version) throw new SearchError('version_unavailable', 'Use syntax_describe for the active release');
    const request = { ...input, pattern: typeof input.pattern === 'string' ? fromTemplate(input.pattern, p) : input.pattern };
    const source = this.source(p);
    const slots = this.slots(p);
    const plan = compile(request, p, source, slots, this.release.key);
    const output = request.return;
    const info = { corpus: p.profile, version: p.version, snapshot: this.release.snapshot,
      mode: output.mode, unit: output.unit, licence: p.licence, attribution: p.attribution };
    return this.execute(signal, async c => {
      const result = await c.runAndReadAll(plan.sql, plan.params).catch((error: unknown) => {
        // DuckDB reports a malformed RE2 pattern only as an Invalid Input Error at execution.
        if (usesRegex(request.pattern) && error instanceof Error && error.message.startsWith('Invalid Input Error:')) {
          throw new SearchError('invalid_pattern', 'Invalid regular expression (RE2 syntax)');
        }
        throw error;
      });
      if (output.mode === 'count') {
        const n = result.value(0, 0);
        if (typeof n !== 'bigint') throw new Error('Invalid count result');
        return { ...info, measure: output.measure, of: output.of, exact: true,
          count: n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : String(n) };
      }
      const hits = result.getRowObjectsJson();
      const rows: Record<string, unknown>[] = [];
      if (!hits.length) return { ...info, rows, returned: 0, has_more: false };
      const visible = hits.slice(0, request.limit);
      const page = visible.map(hit => Object.fromEntries(
        plan.variables.map((v, i) => [v.id, z.string().parse(hit[plan.columns[i]!])]),
      ));
      const ids = new Set(page.flatMap(item => Object.values(item)));
      const units = new Set(page.map(item => item[output.unit]!));
      const key = plan.pruned.length ? pruneKey(p) : null;
      const prune = key && {
        feature: key.feature,
        values: [...new Set(visible.flatMap(hit => plan.pruned.map(column => z.string().parse(hit[column]))))]
          .map(v => key.kind === 'BIGINT' ? BigInt(v) : v),
      };
      const evidence = await hydrate(c, source, slots, p, ids, units, new Set(plan.variables.map(n => n.type)), prune);
      let used = bytes(info) + 2048;
      for (const nodes of page) {
        const row = {
          nodes, ...evidence.context(nodes[output.unit]!, output.include_text),
          evidence: Object.fromEntries(Object.entries(nodes).map(([name, id]) => [name, evidence.byId.get(id)])),
          ...(output.mode === 'units' && output.include_bindings ? { binding_kind: 'witness' } : {}),
        };
        used += bytes(row) + 1;
        if (used > limits.bytes) {
          if (!rows.length) throw tooBig();
          break;
        }
        rows.push(row);
      }
      const more = rows.length < hits.length;
      return { ...info, rows, returned: rows.length, has_more: more, byte_limited: rows.length < page.length,
        ...(more ? { cursor: plan.cursorFor(hits[rows.length - 1]!) } : {}) };
    });
  }
}
