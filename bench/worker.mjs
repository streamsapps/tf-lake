import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { Engine, openCatalog } from '../dist/engine.js';
import { createServer } from '../dist/server.js';
import { startTrace, endTrace } from './reads.mjs';

const { db, release } = await openCatalog(new URL(process.argv[2]));
const server = createServer(new Engine(db, release));
let start, cpu, rss, peak, timer;

async function measure(op) {
  if (op === 'start') {
    rss = peak = process.memoryUsage.rss();
    timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 5);
    start = performance.now();
    cpu = process.cpuUsage();
    return { key: release.key };
  }
  if (op === 'stop') {
    const { user, system } = process.cpuUsage(cpu);
    const wallMs = performance.now() - start;
    clearInterval(timer);
    const end = process.memoryUsage.rss();
    return {
      wallMs, userMs: user / 1000, systemMs: system / 1000,
      startRssBytes: rss, endRssBytes: end, sampledPeakRssBytes: Math.max(peak, end),
      processHighWaterBytes: process.resourceUsage().maxRSS * 1024,
    };
  }

  // Logging is global to this isolated instance, including the per-request connections.
  const c = await db.connect();
  try {
    if (op === 'trace') {
      await startTrace(c);
      return { tracing: true };
    }
    return await endTrace(c);
  } finally {
    c.closeSync();
  }
}

// Available only on this private worker, never on the application server.
server.registerTool('bench_meter', {
  inputSchema: z.strictObject({ op: z.enum(['start', 'stop', 'trace', 'reads']) }),
}, async ({ op }) => ({ structuredContent: await measure(op), content: [] }));
await server.connect(new StdioServerTransport());
