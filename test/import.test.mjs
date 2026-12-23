import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { openStructuralSearch, registerStructuralSearchTools, SearchError } from '@streamsapps/tf-lake';
import greek from '../examples/greek.json' with { type: 'json' };

const dataDir = fileURLToPath(new URL('../data/', import.meta.url));

test('imported engine discovers the supplied release, applies defaults and rejects calls after close', async () => {
  const engine = await openStructuralSearch({ dataDir });
  try {
    const profile = await engine.describe({ corpus: 'greek' });
    assert.equal(profile.version, greek.version);
    const result = await engine.search(greek);
    assert.equal(result.count, 2101);
    await assert.rejects(engine.search({ ...greek, version: '0'.repeat(40) }),
      error => error instanceof SearchError && error.code === 'version_unavailable');
    await assert.rejects(engine.search({ ...greek, limit: 101 }), { name: 'ZodError' });
  } finally {
    await engine.close();
  }
  await engine.close();
  await assert.rejects(engine.describe(), { code: 'closed' });
});

test('registering tools on an existing server leaves the engine lifecycle with its caller', async () => {
  const engine = await openStructuralSearch({ dataDir });
  const server = new McpServer({ name: 'host', version: '1' });
  const client = new Client({ name: 'consumer', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    registerStructuralSearchTools(server, engine);
    await Promise.all([client.connect(a), server.connect(b)]);
    const response = await client.callTool({ name: 'syntax_search', arguments: greek });
    assert.equal(response.structuredContent.count, 2101);
    await client.close();
    await server.close();
    assert.equal((await engine.describe()).corpora.length, 2);
  } finally {
    await engine.close();
  }
});
