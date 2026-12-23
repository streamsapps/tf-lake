const mib = 1024 ** 2;

export function latencyStats(samples) {
  const times = samples.map(s => s.wallMs).sort((a, b) => a - b);
  const quantile = q => times[Math.ceil(times.length * q) - 1];
  return {
    p50: quantile(0.5), p95: quantile(0.95), p99: quantile(0.99),
    meanMs: times.reduce((a, b) => a + b, 0) / times.length,
  };
}

export function summarize({ samples, resources }) {
  const cpu = resources.userMs + resources.systemMs;
  return {
    ...latencyStats(samples),
    cpuMs: cpu / samples.length, cores: cpu / resources.wallMs,
    peakMiB: resources.sampledPeakRssBytes / mib,
    highWaterMiB: resources.processHighWaterBytes / mib,
    requestsPerSec: samples.reduce((n, s) => n + s.requestMs.length, 0) * 1000 / resources.wallMs,
  };
}

export const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export const cells = values => `<tr>${values.map(v => `<td>${escape(v)}</td>`).join('')}</tr>`;
const sum = (items, f) => items.reduce((n, item) => n + f(item), 0);
const decimal = n => n.toFixed(2);

export function reportHtml({ started, host, layouts, cases, iterations, warmup, catalogs, measurements, failures }) {
  const ref = catalogs.current;
  const overview = layouts.map(name => {
    const rows = measurements.filter(r => r.layout === name);
    const { tables, layout, buildMs } = catalogs[name];
    const files = Object.values(tables);
    return cells([name, layout.partition, layout.sort, sum(files, f => f.files),
      decimal(sum(files, f => f.bytes) / mib), buildMs === null ? 'existing' : decimal(buildMs / 1000),
      ...(rows.length === cases.length ? [
        decimal(sum(rows, r => r.summary.meanMs)), decimal(sum(rows, r => r.summary.cpuMs)),
        decimal(Math.max(...rows.map(r => r.summary.highWaterMiB))),
        sum(rows, r => r.io.reads), decimal(sum(rows, r => r.io.bytes) / mib),
      ] : ['INCOMPLETE'])]);
  }).join('');
  const rows = cases.flatMap(id => measurements.filter(r => r.id === id).map(r => {
    const s = r.summary;
    return cells([id, r.layout, decimal(r.startupMs), decimal(r.first.wallMs),
      decimal(s.p50), decimal(s.p95), decimal(s.p99), decimal(s.cpuMs), decimal(s.cores),
      decimal(s.peakMiB), decimal(s.highWaterMiB), decimal(s.requestsPerSec),
      r.io.files, r.io.reads, decimal(r.io.bytes / mib)]);
  })).join('');
  const stages = measurements.filter(r => r.id !== 'discovery-burst' && r.io.statements.length === 3)
    .map(r => cells([r.id, r.layout, ...r.io.statements.flatMap(s => [s.files, decimal(s.bytes / mib)])])).join('');
  const probes = layouts.map(name => cells([name, ...Object.values(catalogs[name].lookup)
    .flatMap(s => [s.files, decimal(s.bytes / mib)])])).join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>NuBerea DuckLake benchmark</title>
<style>body{font:15px/1.5 system-ui;margin:3%;color:#16323e}table{border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{padding:.5em .7em;border-bottom:1px solid #ccd;text-align:right;white-space:nowrap}
td:first-child,th:first-child{text-align:left}thead{position:sticky;top:0;background:#164756;color:white}
tr:hover{background:#e3f2ed}p{max-width:85em}strong{color:#a43016}</style>
<h1>tf-lake · DuckLake</h1>
<p>${escape(started)} · ${escape(host.cpu)} · ${escape(host.platform)} ${escape(host.arch)} · Node ${escape(host.node)}
· DuckDB ${escape(ref.duckdb)} / DuckLake ${escape(ref.ducklake)} · ${ref.threads} threads · ${escape(ref.memoryLimit)} buffer limit</p>
<p>${cases.length} workloads · ${iterations} measured rounds each after a first call and ${warmup} warmups.
${failures.length ? `<strong>${failures.map(escape).join('<br>')}</strong>` : 'All result checks and cross-layout comparisons passed.'}</p>
<h2>One round of every workload</h2>
<table><thead><tr><th>Layout</th><th>Partition</th><th>Sort</th><th>Files</th><th>Data MiB</th><th>Build s</th>
<th>Mean sum ms</th><th>CPU sum ms</th><th>Max RSS MiB</th><th>Read calls</th><th>Read MiB</th></tr></thead><tbody>${overview}</tbody></table>
<p>Equal weight per workload, not a production traffic forecast. Sums use warm round means; peak memory is the largest
process high-water mark, not a sum. Build time covers scratch publication, not source ingestion.</p>
<h2>Pruning probe: same eight Hebrew nodes</h2>
<table><thead><tr><th>Layout</th><th>ID files</th><th>MiB</th><th>+ type files</th><th>MiB</th>
<th>+ book files</th><th>MiB</th><th>+ both files</th><th>MiB</th></tr></thead><tbody>${probes}</tbody></table>
<p>Full-row lookup with known type and book constraints from the Isaiah/Micah example. All four variants must
return identical records. These are isolated reads, not end-to-end timings. Never assume a book for unlocated nodes.</p>
${stages ? `<h2>Page read breakdown</h2><table><thead><tr><th>Workload</th><th>Layout</th>
<th>Match files</th><th>MiB</th><th>Evidence files</th><th>MiB</th><th>Text/refs files</th><th>MiB</th>
</tr></thead><tbody>${stages}</tbody></table>` : ''}
<h2>Per workload</h2><table><thead><tr><th>Workload</th><th>Layout</th><th>Start ms</th><th>First ms</th>
<th>p50 ms</th><th>p95 ms</th><th>p99 ms</th><th>CPU ms</th><th>Cores</th><th>Warm RSS MiB</th>
<th>Max RSS MiB</th><th>Req/s</th><th>Files read</th><th>Read calls</th><th>Read MiB</th></tr></thead><tbody>${rows}</tbody></table>
<p>Fresh local MCP process per row. Startup includes attachment and handshake. First call is process-cold, not disk-cold.
Warm latency includes stdio and result decoding. Discovery is a burst of three concurrent requests. Percentiles use
nearest rank; below 100 rounds p99 is the maximum. CPU is server user + system time per round, including native workers.
Cores are CPU time divided by wall time. Warm RSS sampled every 5 ms; max RSS includes startup and first call.</p>
<p>Read metrics are one separate warm replay, counting DuckDB filesystem READ operations against Parquet, including
repeat reads and evidence hydration. They do not measure physical disk traffic, catalog pages, or cloud requests.
See <a href="metrics.json">metrics.json</a> for raw measurements, input releases and result digests.</p></html>`;
}
