# tf-lake

**Text-Fabric search on a lakehouse.** Run [Text-Fabric](https://github.com/annotation/text-fabric)
search templates over corpora stored as Parquet in a [DuckLake](https://ducklake.select) catalog, from
TypeScript, a native Rust binary or any MCP client.

## Overview

- **Text-Fabric templates.** Indentation, relations, feature conditions and quantifiers, as Text-Fabric
  defines them, or the same pattern as JSON. See the [compatibility table](docs/text-fabric-compatibility.md).
- **Verified against Context-Fabric.** All 83 conformance cases, on the Macula Hebrew and Greek corpora,
  return exactly the tuples Context-Fabric 0.6.0 returns, 823,321 in all, from JSON and from template text.
- **Two engines, one contract.** A TypeScript engine and a native Rust engine take the same input and
  give identical results.
- **Lakehouse storage.** One table per corpus in a DuckLake catalog, local or in S3. Every search is
  read-only, pinned to a snapshot, and runs under a memory budget and a 5-second deadline.
- **MCP tools.** `syntax_describe` and `syntax_search`, for AI agents.

## Available in NuBerea

tf-lake powers structural search in [NuBerea](https://nuberea.com), over the Macula Hebrew and Greek
corpora:

- **NuBerea MCP server.** `https://mcp.nuberea.com/mcp` serves `syntax_describe` and `syntax_search` to
  any MCP client, signed in with a NuBerea account.
- **Claude.** Install the [NuBerea plugin for Claude](https://claude.ai/plugins/id/713d2414-7a3d-4f1f-ac8c-ef07c96c392c%40anthropic-plugin-directory),
  then ask for syntactic searches in plain language.
- **NuBerea chat.** The assistant at [nuberea.com](https://nuberea.com) uses the same tools.

## Installation

The package is published to GitHub Packages. With `@streamsapps:registry=https://npm.pkg.github.com`
configured:

```sh
npm install --save-exact @streamsapps/tf-lake
```

Or install the tarball attached to the [GitHub release](https://github.com/streamsapps/tf-lake/releases).

## Quick start

`dataDir` is a release prepared with `npm run setup` ([development](docs/development.md)).

```js
import { openStructuralSearch } from '@streamsapps/tf-lake';

const engine = await openStructuralSearch({ dataDir: '/path/to/data/' });
const { version } = await engine.describe({ corpus: 'greek' });

// Verses with ἐν inside a prepositional phrase: 2,101.
const result = await engine.search({
  corpus: 'greek', version,
  pattern: `
p:wg class=pp
  w:word lemma=ἐν
`,
  return: { mode: 'count', unit: 'p', measure: 'verses', of: 'w' },
});
await engine.close();
```

As an MCP server over stdio:

```sh
node dist/server.js                     # TypeScript
rust/target/release/tf-lake --stdio     # Rust
```

## Tools

| Tool | Purpose |
| --- | --- |
| `syntax_describe` | Corpora and pinned versions; sections, typed fields per node type, edges, limits and frequent values |
| `syntax_search` | Bindings, distinct units with a witness, or exact counts, with text, references and evidence; paged by cursor |

## Documentation

- [Text-Fabric compatibility](docs/text-fabric-compatibility.md): what is supported and how it is verified
- [Search contract](docs/search-contract.md): request and result shapes, limits
- [Integration](docs/integration.md): hosted and standalone use, registering the MCP tools
- [Development](docs/development.md): setup, the Rust engine, CI and releases
- [Benchmarks](docs/benchmarks.md): local, hosted and against Context-Fabric

## Corpora

| Profile | Corpus | Licence |
| --- | --- | --- |
| `hebrew` | [Macula Hebrew](https://github.com/Clear-Bible/macula-hebrew) | CC BY 4.0 |
| `greek` | [Macula Greek](https://github.com/Clear-Bible/macula-greek) (SBLGNT) | CC BY 4.0 |

Macula Hebrew and Macula Greek Linguistic Corpora, Clear Bible, Inc. © 2022–2024 Biblica, Inc.
Licensed under CC BY 4.0. The corpora are not part of this repository: setup reads their Text-Fabric
projections from Hugging Face, and every result carries the corpus's attribution. Other Text-Fabric
corpora in the same Parquet layout need only a profile file in [graph/profiles](graph/profiles/).

## Acknowledgements

Built on the [Text-Fabric](https://github.com/annotation/text-fabric) data model by Dirk Roorda.
Conformance is checked against [Context-Fabric](https://github.com/Context-Fabric/context-fabric) by
Cody Kingham:

> Kingham, Cody. 2026. ["Introducing Context-Fabric: Scalable Corpus Analysis for the Agentic Era."](https://doi.org/10.7146/hn.171074) *HIPHIL Novum* 11 (3): 26–46. https://doi.org/10.7146/hn.171074

## License

The source code is released under the [MIT License](LICENSE). The corpora keep their own licences,
which `syntax_describe` reports for each one.
