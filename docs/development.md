# Development

## Use the prepared environment

Run from this directory with Node 24.2+ (tested with Node 26.15.1):

```sh
node dist/cli.js --describe
node dist/cli.js examples/hebrew.json
node dist/cli.js examples/greek.json
echo '{"corpus":"hebrew","type":"wg","field":"class"}' | node dist/cli.js --describe -
```

The Hebrew example returns two clauses (Isaiah 2:3, Micah 4:2). It requires
`role=v` on the verb morpheme. With only `pos=verb` and the lemma, 1 Chronicles
10:3 also qualifies: the participle is inside the PP. Direct parenthood
constrains the PP, not the verb's role. Separately, change
`parent_of` to `contains` to include the larger groups and Job 8:10. The Greek
example returns 2,101 distinct verses of the matched words, not the 3,127
bindings or 2,983 distinct prepositional phrases.

**MCP:** open this folder as the VS Code workspace and start
`tf-lake` from *MCP: List Servers*. The included
[configuration](../.vscode/mcp.json) uses stdio. Other clients can launch `node`
with the absolute path to `dist/server.js` as its single argument. No listening
port or persistent daemon is needed. Use `node` directly, not a package manager
that prints banners on stdout.

## Rebuild locally

Publication uses the included [graph model](../graph/structural-graph.v2.json)
(contract `nuberea.structural-graph/2`), [profile inference](../graph/profile.mjs)
and [validator](../graph/validate-structural-graph.mjs). Each corpus has a small
override file in [graph/profiles](../graph/profiles/): the pinned revision and
digest, licence, Text-Fabric section and text formats, the certified keys,
parent edge, table layout, slot type and the fields each node type may publish.
Setup checks the slot type against the Parquet file and keeps the listed fields
that carry values; edge endpoint pairs are inferred from the file and
validated. The shared DuckLake mode reads the same lists instead of scanning. Setup also writes a per-corpus slot index table (section, reference
and rendered text per slot) used for scopes, references, text and verse counts.

The first setup needs the DuckLake extension installed or network access for
DuckDB to install it. The source Parquet files must be present locally. Use the
standard Hugging Face cache (`HF_HUB_CACHE` or `HF_HOME`) or supply
`<PROFILE>_PARQUET` (for example `HEBREW_PARQUET`) as absolute
file paths. The required files are `tf-projection/parquet/corpus.parquet` at
these immutable releases:

| Profile | Dataset | Revision | Licence |
| --- | --- | --- | --- |
| `hebrew` | NuBerea/macula-hebrew-syntax | `3945513586ab53b57eb92f9fbc8fe07c1583205e` | CC BY 4.0 |
| `greek` | NuBerea/macula-sblgnt-syntax | `3e909b18f02745cc3da44e32162bec6d24a7fe86` | CC BY 4.0 |

```sh
npm ci
npm run setup                               # hebrew,greek
npm test
```

Setup verifies each file's digest, validates the staged and published tables,
and promotes `data/active.json` only on success. Each publication creates a
new catalog under `data/<key>/` with its own Parquet directory. Old
catalogs are not deleted. Restart clients to pick up a new publication; rebuilding
is not necessary between searches. Run `npm run build` for code-only changes.
The tests launch the actual MCP server and require the prepared data. Do not
commit or redistribute generated catalogs. Sources are credited in results;
see the [Macula Hebrew](https://github.com/Clear-Bible/macula-hebrew) and
[Macula Greek](https://github.com/Clear-Bible/macula-greek) source terms and
the attribution recorded in each profile.

## Native Rust version

The [Rust implementation](../rust/src/) is a separate native CLI and stdio MCP
server. To try it in VS Code, stop the TypeScript server and start
`tf-lake-rust` in *MCP: List Servers*. Enable only one at a
time because both provide `syntax_describe` and `syntax_search`. Both read the
same local release; switching does not republish any data.

```sh
rust/target/release/tf-lake --describe
rust/target/release/tf-lake examples/hebrew.json
rust/target/release/tf-lake examples/greek.json
```

For a fresh checkout, complete the [lake setup](#rebuild-locally) and install stable Rust
with Cargo (tested on macOS arm64 with Rust 1.100.1). On the prepared machine,
the build wrapper finds the project-local toolchain automatically.

```sh
npm run rust:build
npm run rust:test
node rust/cargo.mjs clippy --release --locked -- -D warnings
```

The wrapper exports the TypeScript contract as JSON Schema for validation and
tool discovery at build time. The Rust compiler, query execution, evidence
rendering, cursor handling and MCP transport run natively. The binary uses the
DuckDB 2.0.1 shared library already supplied by the Node bindings, not a second
bundled database. Keep that library installed and rebuild after moving the
workspace: the local build embeds its library and data paths.

For an existing DuckLake 1.1 catalog, upgrading from DuckDB 2.0.0 does not
require republishing the graphs. Stop the local MCP servers, run `npm ci`,
then install the extension for the new runtime and rebuild both readers:

```sh
node --input-type=module -e "import { DuckDBInstance } from '@duckdb/node-api'; const db = await DuckDBInstance.create(':memory:'); const c = await db.connect(); await c.run('INSTALL ducklake'); c.closeSync(); db.closeSync()"
npm run rust:build
```

Restart the selected MCP server. Both readers attach the catalog read-only
with automatic migration disabled. Do not copy a previous version's extension.

## CI and releases

Pull requests, `main`, `v*` tags and manual runs build TypeScript and Rust,
run Clippy and exercise both engines against a disposable synthetic DuckLake
graph. The workflow installs the tarball in an isolated consumer and retains
it with its SHA-256 checksum. Run `npm ci && npm run rust:build && npm run
test:ci` locally. The first run requires access to the DuckLake extension.

For full-corpus tests and both benchmark reports, configure a repository
`HF_TOKEN` with approved read access to the two pinned datasets. Dispatch
**Structural search** on `main` with `benchmark=true`. Only reports are
uploaded; no catalog, TF cache, or corpus files are released.

Release a stable version by committing the package and lockfile version on
`main`, then pushing a matching `vMAJOR.MINOR.PATCH` tag. The release job
requires a newer stable version, checks the tested archive, publishes it with
the `latest` tag to GitHub Packages using the workflow token, and attaches
that archive and its checksum to a GitHub Release. Do not publish to public npm.
GitHub Packages access for another repository must be granted explicitly
in the package's **Manage Actions access** settings.
