import { readFile } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { describeSchema, searchSchema } from './contract.ts';
import { openLocal } from './engine.ts';

const args = process.argv.slice(2);
const nonCommercial = args.includes('--noncommercial');
if (nonCommercial) args.splice(args.indexOf('--noncommercial'), 1);
const describe = args[0] === '--describe';
if (describe) args.shift();
if (args.length > 1 || (!describe && !args.length)) {
  throw new Error('Usage: node dist/cli.js [--noncommercial] [--describe] <request.json | ->');
}
const input: unknown = args[0] ? JSON.parse(args[0] === '-' ? await text(process.stdin) : await readFile(args[0], 'utf8')) : {};
const engine = await openLocal(undefined, { nonCommercial });
try {
  const result = describe
    ? await engine.describe(describeSchema.parse(input))
    : await engine.search(searchSchema.parse(input));
  console.log(JSON.stringify(result, null, 2));
} finally {
  engine.close();
}
