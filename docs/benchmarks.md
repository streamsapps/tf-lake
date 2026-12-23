# Benchmarks

Run these after the [local setup](development.md#rebuild-locally).

## Benchmark the local lake

Run after setup, preferably with other heavy work stopped:

```sh
npm run bench
npm run bench -- --layouts current --iterations 5 --warmup 1
npm run bench -- --layouts type-node,type-lemma --cases he-lemma,he-lemma-book,he-parent-page --iterations 100
```

Open the printed `bench-results/<timestamp>/report.html` and keep its companion
`metrics.json` for raw samples, server settings, dataset IDs, result digests and
per-statement read counts. The default runs 11 workloads across four layouts;
each gets a fresh MCP process, one first request, two warmups, 20 timed rounds,
and a separate I/O replay. Use 100+ rounds for tail latency. The first request
is cold for that server, **not** a cold OS disk cache. No caches are flushed.
The runner builds temporary alternatives one at a time from the pinned snapshot,
checks their sizes and row counts, and removes them after use. Only the layout
builder can spill up to 2 GB to scratch disk; timed searches retain the 512 MB
spill limit and 1 GB memory limit. The runner never promotes
them. The active catalog is always the baseline.

| Layout | Partition | Within-partition sort |
| --- | --- | --- |
| `current` | book | sentence, type priority, node ID |
| `type-node` | node type | node ID |
| `type-lemma` | node type | lemma, node ID |
| `book-type` | book and node type | node ID |

These test Parquet file and row-group pruning, not conventional secondary indexes.
The [workload definitions](../bench/cases.mjs) cover parallel discovery, rare and
book-scoped lemma searches, a node lookup, verse scope, parenthood versus
containment, counting versus returning evidence, a 50-binding page and a
valued edge. Add cases there with expected outputs. A tool error, result mismatch
or missing read trace fails the run. The comparison ignores only the catalog's
snapshot and opaque cursor; it still checks page flags, IDs, features and text.
The report stores digests, not result bodies.

- Latency is measured at the actual stdio MCP client. A discovery round is three
  concurrent requests; the report gives burst wall time, and JSON has individual
  request latencies. Throughput includes client-side validation between rounds.
- CPU is server process user + system time across native and JS threads, divided
  by measured rounds. Average cores = CPU time / elapsed server time. Warm RSS
  includes native memory and is sampled every 5 ms; process high-water RSS also
  includes startup and the first request. Neither is heap-only memory.
- The trace sums DuckDB filesystem READ bytes and calls for Parquet files,
  including repeated ranges. Page queries separate matching, evidence and
  text/reference retrieval. These are not physical SSD reads or billed S3
  requests. Catalog I/O is excluded. The eight-node lookup probe tests whether
  supplying known book and type constraints reduces reads without changing rows.

**First local comparison (Apple M2 Pro, 20 rounds):** for one equally weighted
round of each workload, `type-node` reduced the sum of mean latencies from
1,040 to 841 ms and peak RSS from 389 to 363 MiB. `type-lemma` had the lowest
CPU (1,598 vs 2,390 ms) and read volume (314 vs 595 MiB). Book partitioning
still won for the scoped Hebrew lemma lookup. In the isolated parameterized
eight-ID probe, adding known book IDs to the existing layout reduced file reads
from 40 distinct files to 2. Only pass book constraints when established by the
binding: some node types have no book ID. Do not assume local timing transfers
to remote storage; repeat with representative traffic and storage before rollout.

## Benchmark a hosted NuBerea MCP endpoint

`npm run bench:mcp` sends the same workloads, and optionally the conformance
cases, through a deployed NuBerea MCP server instead of a local process:

```sh
npm run bench:mcp -- --endpoint https://mcp.nuberea.com/mcp
npm run bench:mcp -- --endpoint https://mcp.nubereappe.com/mcp --suite all --iterations 20
npm run bench:mcp -- --endpoint https://mcp.nuberea.com/mcp --suite conformance --cases gr-agree,he-without
```

It signs in through the endpoint's own OAuth server: it registers a public
client, opens the sign-in page in your browser and receives the code on a
`127.0.0.1` callback (PKCE S256, `state` checked). `--no-open` prints the link
instead. Tokens stay in memory. For unattended runs, put an access token in
`NUBEREA_MCP_TOKEN` (or the variable `--token-env` names). The account must be
entitled to the structural tools; the run stops if `syntax_search` is not offered.

- `--suite workloads` (default) runs [the workload definitions](../bench/cases.mjs)
  with the endpoint's own dataset versions, checked against the same expected
  outputs: one first request, then `--warmup` (1) and `--iterations` (5) rounds.
  Latency is measured at this client, so it includes your network path, TLS, the
  gateway and the hosted engine. Server CPU, memory and reads are not reported.
- `--suite conformance` sends each conformance pattern in count mode and compares
  the exact count with Context-Fabric's from a local `npm run conformance` report
  (the newest under `bench-results/`, or `--expected <results.json>`). A tool error
  is reported as `rejected`; it usually means the endpoint runs an engine without
  that feature. Only counts are compared remotely, so thousands of bindings are not
  paged over the network; the local conformance run remains the tuple-level check.
- `--suite all` runs both. Cases for a corpus the endpoint does not serve are
  skipped. The run fails if any check fails or the lake snapshot changes during it,
  and writes `bench-results/remote-<host>-<timestamp>/metrics.json`.

## Direct comparison with Context-Fabric

On the prepared machine, run `npm run bench:cf`. For a new checkout, first
complete the [local lake setup](development.md#rebuild-locally), then install the optional comparison
environment (Python 3.13+, macOS or Linux):

```sh
python3.13 -m venv .venv-cf
.venv-cf/bin/python -m pip install -r bench/requirements-cf.txt
npm run bench:cf
npm run bench:cf -- --layouts current --cases he-parent,he-contains,gr-pp --iterations 50
```

Set `CF_PYTHON` to an equivalent interpreter if needed. To check semantics rather
than speed, run `npm run conformance`: it compares the complete tuple multiset of
every [conformance case](../bench/conformance-cases.mjs) on Context-Fabric and both
DuckLake engines and writes `bench-results/conformance-<timestamp>/results.json`.
Select corpora with `-- --corpus hebrew,greek` or cases with
`-- --cases id1,id2`. The optional benchmark
uses the published **Context-Fabric 0.6.0 Rust-backed wheel**, not the Python
Text-Fabric reference or a local build of the upstream checkout. Production
search does not import Python.

The first run converts each pinned graph it needs from DuckLake to native `.tf`
directories via a temporary Parquet copy and the included
[TF exporter](../bench/context_fabric.py).
All node IDs, exact slots, typed feature columns and directed links (including
valued edges) are exported, not just the columns queried. These are derived
TF files, not independently downloaded treebanks. Context-Fabric compiles
them to `graph.cfr`. Node/slot counts and the feature inventory are checked.
The exports and mapped caches stay in `data/cf/<catalog-key>/` (about 745 MiB
for the two Macula releases); later runs verify their fingerprint before reuse.
Export and compilation times appear separately in the report.

The [nine paired queries](../bench/paired-cases.mjs) use identical atom order.
The Node worker validates JSON, compiles the production match plan and
materializes all binding IDs. The Python worker opens the mapped graph and
fully consumes `S.search` for the corresponding TF template. Each engine
and case runs in a fresh process. No MCP, paging, evidence fetching, text,
or count reduction is included. In particular, `gr-pp` returns all 3,127
pairs rather than the first 50. Every run checks cardinality and a digest of
the sorted tuples, retaining duplicates. Any mismatch aborts the comparison.

By default `current`, `type-node` and `type-lemma` are compared against the
same Context-Fabric results. The active lake is always included. Use
`--layouts current` for the shortest comparison. See the printed
`bench-results/cf-<timestamp>/report.html` and `metrics.json` for raw timings,
templates, input patterns and provenance. Latencies exclude process startup
and checksum calculation. Peak RSS includes runtime allocations, mapped
pages and preceding validation work. Major page faults are recorded, but
are not equivalent to Parquet READ bytes. Use `npm run bench` separately
for the full MCP path and its I/O breakdown.

## Compare all three implementations

After the [Context-Fabric setup](#direct-comparison-with-context-fabric):

```sh
npm run bench:rust
npm run bench:rust -- --layouts current --cases he-parent,gr-pp --iterations 50
```

The first command runs all nine matched workloads on Context-Fabric and on both
DuckLake implementations using `current`, `type-node` and `type-lemma`. Each
Rust/TypeScript pair shares the same physical catalog, snapshot, four-thread
limit and memory settings; run order alternates by workload. A tuple mismatch
fails the comparison. The `rust-` report under `bench-results/` compares
**direct, complete binding materialization**, not end-to-end MCP latency.
The measurements include each implementation's validation, driver and
allocation costs. Context-Fabric uses its own compiled graph rather than SQL.
`npm run bench` still measures the TypeScript MCP server separately.
