import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { openLocal, type Engine } from './engine.ts';
import { registerStructuralSearchTools } from './tools.ts';

export function createServer(engine: Engine) {
  const server = new McpServer({ name: 'tf-lake', version: '0.1.1' }, {
    instructions: 'Use syntax_describe to list corpora, then obtain the version, slot type, section levels, node types, fields and edges before searching. Slots differ by corpus (Macula Hebrew morphemes, Macula Greek words). Compare unit counts with binding counts; never infer dependencies from proximity.',
  });

  registerStructuralSearchTools(server, engine);
  server.server.onclose = () => engine.close();
  return server;
}

if (import.meta.main) {
  // Non-commercial corpora (CC BY-NC) are served only when explicitly requested.
  const server = createServer(await openLocal(undefined, { nonCommercial: process.argv.includes('--noncommercial') }));
  await server.connect(new StdioServerTransport());
}
