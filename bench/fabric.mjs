import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCatalog } from '../dist/engine.js';

const script = fileURLToPath(new URL('./context_fabric.py', import.meta.url));
const python = process.env.CF_PYTHON ?? fileURLToPath(new URL('../.venv-cf/bin/python', import.meta.url));

export function fabric(operation, dir, input) {
  const result = execFileSync(python, [script, operation, dir], {
    input: JSON.stringify(input), encoding: 'utf8', timeout: 300_000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  const data = JSON.parse(result);
  assert.equal(data.version, '0.6.0', 'Use the pinned Context-Fabric runtime');
  return data;
}

async function fingerprint(dir) {
  const hash = createHash('sha256');
  const files = (await readdir(join(dir, 'tf'))).filter(name => name.endsWith('.tf')).sort();
  for (const file of ['graph.cfr', ...files.map(name => `tf/${name}`)]) {
    hash.update(file);
    for await (const chunk of createReadStream(join(dir, file))) hash.update(chunk);
  }
  return hash.digest('hex');
}

export async function prepareFabric(corpus, expectedKey) {
  const { db, release } = await openCatalog();
  try {
    assert.equal(release.key, expectedKey);
    const profile = release.profiles[corpus];
    const revision = createHash('sha256').update(await readFile(script)).update(release.snapshot).digest('hex').slice(0, 12);
    const base = fileURLToPath(new URL(`../data/cf/${release.key}/`, import.meta.url));
    const dir = join(base, `${corpus}-${revision}`);
    const manifest = join(dir, 'manifest.json');
    if (existsSync(manifest)) {
      const meta = JSON.parse(await readFile(manifest, 'utf8'));
      assert.equal(meta.sourceSha256, profile.sha256);
      assert.equal(meta.fingerprint, await fingerprint(dir), 'TF inputs or mapped cache changed');
      return { dir, meta: { ...meta, reused: true } };
    }
    await mkdir(base, { recursive: true });
    const staging = await mkdtemp(join(base, `stage-${corpus}-`));
    try {
      const file = join(staging, 'source.parquet');
      const c = await db.connect();
      try {
        await c.runAndReadAll(`COPY (SELECT * FROM nuberea.${profile.relation} AT (VERSION => ${release.snapshot}))
          TO '${file.replaceAll("'", "''")}' (FORMAT PARQUET, COMPRESSION ZSTD)`);
      } finally {
        c.closeSync();
      }
      const built = fabric('prepare', staging, profile);
      await unlink(file);
      const meta = { ...built, sourceSha256: profile.sha256, sourceRevision: profile.version,
        fingerprint: await fingerprint(staging) };
      await writeFile(join(staging, 'manifest.json'), JSON.stringify(meta, null, 2));
      await rename(staging, dir);
      return { dir, meta: { ...meta, reused: false } };
    } catch (error) {
      await rm(staging, { recursive: true });
      throw error;
    }
  } finally {
    db.closeSync();
  }
}
