# Integration

## Install

The package is `@streamsapps/tf-lake`, published to GitHub Packages. With
GitHub Packages read access and `@streamsapps:registry=https://npm.pkg.github.com`
configured, install the stable release and commit the resulting lockfile:

```sh
npm install --save-exact @streamsapps/tf-lake@latest
```

Alternatively, obtain the **same tested tarball** from the latest
GitHub Release using a GitHub CLI account with repository read access:

```sh
gh release download -R streamsapps/tf-lake -p '*.tgz' -p SHA256SUMS
shasum -a 256 -c SHA256SUMS
npm install ./streamsapps-tf-lake-*.tgz
```

Use an empty download directory and retain the archive at its installed relative
path for `npm ci`. Never put credentials in package URLs or source control.

## Hosted: a shared DuckLake

```ts
const engine = await openStructuralSearch({ connect: () => instance.connect() });
```

Pass a factory for fresh connections to the host's existing DuckDB instance.
It must have the read-only `nuberea` DuckLake attachment and both Macula
treebank tables. The host owns S3 authentication, refresh, and the instance.
The package checks the graph columns, edges and node types, reads only the
type column for counts at startup, and pins queries and evidence to the
snapshot selected at open. The publisher remains responsible for validating
graph contents. Use the opaque version from `syntax_describe`, not a Hugging
Face revision; a new snapshot invalidates prior versions and cursors.
Closing the engine releases its handle, not the host instance. This mode
does not open a second database, stage an archive, or use the Rust subprocess.
It serves only the two Macula profiles (CC BY 4.0), described by the same
[override files](../graph/profiles/) as the standalone release. Sections,
references and text are read from the slot rows, so the lake needs no slot
index tables, and evidence reads stay within the page's own `book_id`
partitions.

## Standalone: a local release

Use a trusted, absolute `dataDir` pointing to the **prepared release directory** ([setup](development.md#rebuild-locally))
containing `active.json` and the matching catalog folder, not to a Parquet file
or the catalog itself. The package does not contain the
corpora, active manifest, compiled Rust executable, or credentials.

```ts
import { openStructuralSearch } from '@streamsapps/tf-lake';

async function example(dataDir: string) {
  const engine = await openStructuralSearch({ dataDir });
  try {
    const profile = await engine.describe({ corpus: 'greek' });
    if (!('version' in profile)) throw new Error('Missing Greek release');
    return await engine.search({
      corpus: 'greek', version: profile.version,
      pattern: {
        nodes: [
          { id: 'p', type: 'wg', where: { field: 'class', op: 'eq', value: 'pp' } },
          { id: 'w', type: 'word', where: { field: 'lemma', op: 'eq', value: 'ἐν' } },
        ],
        relations: [{ from: 'p', op: 'contains', to: 'w' }],
      },
      return: { mode: 'count', unit: 'p', measure: 'verses', of: 'w' },
    });
  } finally {
    await engine.close();
  }
}
```

Corpora licensed for non-commercial use only are hidden unless the engine is
opened with `nonCommercial: true` (the servers and CLIs take
`--noncommercial`). Leave it unset in any paid or commercial deployment; a
hidden corpus answers `version_unavailable` exactly like one that is not
published. `syntax_describe` reports each corpus's `licence`.

For a service, **open once at startup**, reuse the instance across calls and
await `engine.close()` after requests drain at shutdown. `describe` and `search`
accept an optional `AbortSignal` as the second argument. The package exports
`SearchInput`, `SearchResult`, `DescribeInput`, `DescribeResult`, `StructuralSearch`,
`SearchError` and the input schemas. It can also be loaded with `require()` on
supported Node versions. Importing the package does not open a database,
register tools or start a server.

To register the same two tools on an existing MCP SDK 2.4 server, import
`registerStructuralSearchTools` and call `registerStructuralSearchTools(server, engine)`
once **before connecting**. `getStructuralSearchToolsList()` exposes the same
descriptions and schemas for HTTP discovery. The host owns authentication, authorization, transport
and shutdown. Do not register both backends on one server.

By default TypeScript opens a dedicated read-only DuckLake attachment using the
host's `@duckdb/node-api` peer (tested with `2.0.0-r.1` and `2.0.1-r.2`).
Install DuckLake for that exact runtime. To use the native Rust engine instead,
pass `rustExecutable` alongside `dataDir`, pointing to the local
`rust/target/release/tf-lake` binary built with DuckDB 2.0.1. This
starts one reusable stdio child and passes the configured data root to it.
Both paths use the same input and output shapes. Supply paths only from
application configuration, never user input. This interface expects the
local release contract, not an arbitrary hosted lake.
