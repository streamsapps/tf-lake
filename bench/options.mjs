import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { layouts } from './layouts.mjs';

export function benchmarkOptions(cases, defaults = Object.keys(layouts), args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    iterations: { type: 'string', default: '20' }, warmup: { type: 'string', default: '2' },
    layouts: { type: 'string', default: defaults.join(',') },
    cases: { type: 'string', default: cases.map(c => c.id).join(',') },
  } });
  function repetitions(value, min) {
    const n = Number(value);
    assert.ok(Number.isInteger(n) && n >= min && n <= 1000, `Expected ${min}..1000 repetitions`);
    return n;
  }
  function select(value, choices) {
    const names = [...new Set(value.split(','))];
    for (const name of names) assert.ok(choices.includes(name), `Unknown ${name}; choose from ${choices.join(', ')}`);
    return names;
  }
  const selected = select(values.cases, cases.map(c => c.id));
  return {
    iterations: repetitions(values.iterations, 1), warmup: repetitions(values.warmup, 0), selected,
    workloads: cases.filter(c => selected.includes(c.id)),
    names: ['current', ...select(values.layouts, Object.keys(layouts)).filter(n => n !== 'current')],
  };
}
