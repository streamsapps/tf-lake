import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { describeSchema, searchSchema, SearchError, type Describe, type Search } from './contract.ts';

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const describe = {
  description: 'List pinned Text-Fabric corpora (Macula Hebrew and Greek) with licence and slot type. Supply corpus for section levels, fields by type and directed edges; add type and field for frequent values.',
  annotations, inputSchema: describeSchema,
};
const search = {
  description: 'Match named structural nodes on one pinned release. Use contains for exact slot membership, parent_of for immediate groups where the corpus declares a parent edge, edge for a declared directed link (Macula subjref). No implicit order. In Macula Hebrew, pos=verb includes participles inside phrases. Add role=v on the morpheme when seeking a verbal predicate, not just a verb anywhere in the clause. Text-Fabric style constraints: ne and regex filters; same/different slots, disjoint, shared first/last slot or boundary (distance k for nearness), canonical_precedes; edges in either direction or with value conditions; feature compares a field across two variables (ignore strips a regex first). Node quantifiers (without, where/have, with alternatives) test sub-patterns that see only the ID of that node. pattern may also be a Text-Fabric search template, parsed against the corpus fields; its unnamed atoms are _1, _2, ... in template order. Scope by section levels (book/chapter/verse, or section for any corpus). Count bindings, distinct units, or verses (lowest section level) of a named node. For another page repeat the pattern and cursor.',
  annotations, inputSchema: searchSchema,
};

export function getStructuralSearchToolsList(): Array<{
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}> {
  return Object.entries({ syntax_describe: describe, syntax_search: search }).map(([name, tool]) => ({
    name, description: tool.description, inputSchema: z.toJSONSchema(tool.inputSchema, { io: 'input' }),
  }));
}

async function respond(run: () => Promise<Record<string, unknown>>) {
  try {
    const data = await run();
    return { structuredContent: data, content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
  } catch (error) {
    if (!(error instanceof SearchError)) console.error(error);
    const detail = error instanceof SearchError
      ? { code: error.code, message: error.message }
      : { code: 'execution_error', message: 'Search failed. See local server stderr.' };
    return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(detail) }] };
  }
}

export function registerStructuralSearchTools(server: Pick<McpServer, 'registerTool'>, engine: {
  describe(args: Describe, signal?: AbortSignal): Promise<Record<string, unknown>>;
  search(args: Search, signal?: AbortSignal): Promise<Record<string, unknown>>;
}) {
  server.registerTool('syntax_describe', describe, (args, ctx) => respond(() => engine.describe(args, ctx.mcpReq.signal)));
  server.registerTool('syntax_search', search, (args, ctx) => respond(() => engine.search(args, ctx.mcpReq.signal)));
}
