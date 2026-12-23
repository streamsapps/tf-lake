import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { DuckDBConnection } from '@duckdb/node-api';
import {
  describeSchema, searchSchema, SearchError,
  type Describe, type DescribeInput, type Search, type SearchInput,
} from './contract.ts';

export { describeSchema, searchSchema, SearchError, type DescribeInput, type SearchInput };
export { registerStructuralSearchTools, getStructuralSearchToolsList } from './tools.ts';

export interface StructuralSearchOptions {
  /** Directory containing active.json and the referenced local catalog. */
  dataDir: string;
  /** Use one persistent native server instead of the in-process TypeScript engine. */
  rustExecutable?: string;
  /**
   * Also serve profiles whose licence excludes commercial use (for example CC BY-NC 4.0).
   * Leave unset for paid or commercial deployments.
   */
  nonCommercial?: boolean;
}

const identity = z.object({
  corpus: z.string(), version: z.string(), licence: z.string(), attribution: z.string(),
});
const release = identity.extend({ snapshot: z.string() });
const slotType = z.string();
const fieldType = z.enum(['VARCHAR', 'BIGINT']);
const discovery = z.union([
  z.object({ snapshot: z.string(), corpora: z.array(identity.extend({ slotType })) }),
  release.extend({
    dataset: z.string(), contract: z.string(), nodes: z.string(), slots: z.string(), slotType,
    sections: z.array(z.object({ type: z.string(), feature: z.string(), kind: fieldType })),
    parent: z.string().nullable(),
    fields: z.record(z.string(), z.record(z.string(), fieldType)),
    edges: z.record(z.string(), z.object({ kind: z.string(), pairs: z.array(z.tuple([z.string(), z.string()])) })),
    operators: z.array(z.string()), filters: z.array(z.string()), limits: z.record(z.string(), z.number()),
  }),
  release.extend({
    type: z.string(), field: z.string(),
    values: z.array(z.object({ feature_value: z.string(), frequency: z.string() })),
  }),
]);
const evidence = z.object({
  id: z.string(), type: z.string(), slots: z.array(z.string()),
  features: z.record(z.string(), z.string().nullable()),
});
const result = z.discriminatedUnion('mode', [
  release.extend({
    mode: z.literal('count'), unit: z.string(), measure: z.enum(['units', 'bindings', 'verses']),
    of: z.string().optional(), exact: z.literal(true), count: z.union([z.int(), z.string()]),
  }),
  release.extend({
    mode: z.enum(['units', 'bindings']), unit: z.string(), returned: z.int(), has_more: z.boolean(),
    cursor: z.string().optional(), byte_limited: z.boolean().optional(),
    rows: z.array(z.object({
      nodes: z.record(z.string(), z.string()), refs: z.array(z.string()), text: z.string().optional(),
      evidence: z.record(z.string(), evidence), binding_kind: z.literal('witness').optional(),
    })),
  }),
]);
export type SearchResult = z.infer<typeof result>;
export type DescribeResult = z.infer<typeof discovery>;
export interface StructuralSearch {
  describe(input?: DescribeInput, signal?: AbortSignal): Promise<DescribeResult>;
  search(input: SearchInput, signal?: AbortSignal): Promise<SearchResult>;
  close(): Promise<void>;
}

async function openRust(executable: string, dataDir: string, nonCommercial: boolean) {
  const { Client } = await import('@modelcontextprotocol/client');
  const { StdioClientTransport, getDefaultEnvironment } = await import('@modelcontextprotocol/client/stdio');
  const client = new Client({ name: 'tf-lake', version: '0.1.1' });
  try {
    await client.connect(new StdioClientTransport({
      command: resolve(executable), args: ['--stdio', ...(nonCommercial ? ['--noncommercial'] : [])],
      env: { ...getDefaultEnvironment(), NUBEREA_SEARCH_DATA_DIR: dataDir },
    }));
  } catch (error) {
    await client.close();
    throw error;
  }
  async function call(name: string, args: Search | Describe, signal?: AbortSignal) {
    const response = await client.callTool({ name, arguments: args }, { signal });
    if (response.isError) {
      const detail = z.object({ code: z.string(), message: z.string() }).parse(response.structuredContent);
      throw new SearchError(detail.code, detail.message);
    }
    return response.structuredContent;
  }
  return {
    describe: (args: Describe, signal?: AbortSignal) => call('syntax_describe', args, signal),
    search: (args: Search, signal?: AbortSignal) => call('syntax_search', args, signal),
    close: () => client.close(),
  };
}

async function openBackend(options: StructuralSearchOptions | SharedDuckLakeOptions) {
  if ('connect' in options) return (await import('./shared.ts')).openShared(options.connect);
  const dataDir = resolve(z.string().min(1).parse(options.dataDir));
  const nonCommercial = z.boolean().default(false).parse(options.nonCommercial);
  return options.rustExecutable === undefined
    ? (await import('./engine.ts')).openLocal(pathToFileURL(dataDir + sep), { nonCommercial })
    : openRust(z.string().min(1).parse(options.rustExecutable), dataDir, nonCommercial);
}

export interface SharedDuckLakeOptions {
  /** Return a new, independently closable connection on the host's read-only nuberea attachment. */
  connect: () => Promise<DuckDBConnection>;
  dataDir?: never;
  rustExecutable?: never;
  /** The shared lake serves only the commercially licensed Macula profiles. */
  nonCommercial?: never;
}

export async function openStructuralSearch(options: StructuralSearchOptions | SharedDuckLakeOptions): Promise<StructuralSearch> {
  const engine = await openBackend(options);
  let closed = false;
  function checkOpen() {
    if (closed) throw new SearchError('closed', 'Structural search is closed');
  }
  return {
    async describe(input = {}, signal) {
      checkOpen();
      return discovery.parse(await engine.describe(describeSchema.parse(input), signal));
    },
    async search(input, signal) {
      checkOpen();
      return result.parse(await engine.search(searchSchema.parse(input), signal));
    },
    async close() {
      if (closed) return;
      closed = true;
      await engine.close();
    },
  };
}
