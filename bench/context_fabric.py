"""Prepare complete local TF graphs, or measure native mapped searches in a fresh process."""

import hashlib
from itertools import groupby
import json
import resource
import sys
import time
from pathlib import Path

import cfabric
import psutil


def _tf_header(metadata: dict[str, str | None], kind: str) -> list[str]:
    return [f"@{kind}", *(f"@{k}" if v is None else f"@{k}={v}" for k, v in metadata.items()), ""]


def _tf_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace("\t", "\\t").replace("\n", "\\n")


def _ranges(values: list[int]) -> str:
    parts = []
    for _, group in groupby(enumerate(values), key=lambda pair: pair[1] - pair[0]):
        run = [value for _, value in group]
        parts.append(str(run[0]) if len(run) == 1 else f"{run[0]}-{run[-1]}")
    return ",".join(parts)


def export_tf(root: Path, profile: dict) -> dict:
    # Import DuckDB only in the export process, never while timing CF.
    import duckdb

    model = Path(__file__).resolve().parents[1] / "graph" / "structural-graph.v2.json"
    core = json.loads(model.read_text(encoding="utf8"))["core"]

    tf = root / "tf"
    tf.mkdir()
    with duckdb.connect(config={"threads": 2}) as db:
        db.from_parquet(str(root / "source.parquet")).create_view("g")
        schema = {row[0]: row[1] for row in db.execute("DESCRIBE g").fetchall()}
        extras = {name: kind for name, kind in schema.items() if name not in core}
        for name, kind in {"otype": "VARCHAR", "oslots": "BIGINT[]", **extras}.items():
            col = {"otype": "__tf_otype", "oslots": "__tf_slots"}.get(name, name)
            if not col.isidentifier() or name == "otext":
                raise ValueError(f"Unsupported TF feature name {name}")
            valued = kind.startswith("STRUCT(")
            edge = kind.endswith("[]")
            meta = {"valueType": "str" if "VARCHAR" in kind else "int"}
            if valued:
                meta["edgeValues"] = None
            where = f'__tf_node > {int(profile["slots"])}' if name == "oslots" else f'"{col}" IS NOT NULL'
            rows = db.execute(f'SELECT __tf_node, "{col}" FROM g WHERE {where} ORDER BY __tf_node')
            with (tf / f"{name}.tf").open("w", encoding="utf8") as out:
                out.write("\n".join(_tf_header(meta, "edge" if edge else "node")) + "\n")
                while batch := rows.fetchmany(16384):
                    for node, value in batch:
                        if valued:
                            for item in value:
                                label = item["value"]
                                if label is None:
                                    raise ValueError(f"Missing edge label: {name} at {node}")
                                out.write(f'{node}\t{item["target"]}\t{_tf_escape(str(label))}\n')
                        elif edge:
                            if value:
                                out.write(f"{node}\t{_ranges(sorted(value))}\n")
                        else:
                            out.write(f"{node}\t{_tf_escape(str(value))}\n")
    # The profile's own otext: section levels and its text-orig-full template.
    config = {"sectionTypes": ",".join(s["type"] for s in profile["sections"]),
              "sectionFeatures": ",".join(s["feature"] for s in profile["sections"]),
              f'fmt:{profile["text"]["format"]}': profile["text"]["template"]}
    (tf / "otext.tf").write_text("\n".join(_tf_header(config, "config")) + "\n", encoding="utf8")
    return extras


def prepare(root: Path, profile: dict) -> dict:
    start = time.perf_counter()
    features = export_tf(root, profile)
    exported = time.perf_counter()
    fabric = cfabric.Fabric(locations=str(root / "tf"), silent="deep")
    cache = root / "graph.cfr"
    if not fabric.compile(str(cache), None, "deep"):
        raise RuntimeError("Context-Fabric compilation failed")
    compiled = time.perf_counter()
    api = fabric.openMapped(str(cache))
    if (api.F.otype.maxNode, api.F.otype.maxSlot) != (int(profile["nodes"]), int(profile["slots"])):
        raise ValueError("TF node or slot count differs from the pinned graph")
    edges = {key for key, kind in features.items() if kind.endswith("[]")}
    if set(api.Eall(warp=False)) != edges or set(api.Fall(warp=False)) != set(features) - edges:
        raise ValueError("Mapped TF feature inventory differs from Parquet")
    return {"exportMs": (exported - start) * 1000, "compileMs": (compiled - exported) * 1000,
            "nodes": api.F.otype.maxNode, "slots": api.F.otype.maxSlot,
            "features": len(features) - len(edges), "edges": len(edges),
            "tfBytes": sum(f.stat().st_size for f in (root / "tf").glob("*.tf")),
            "mappedBytes": cache.stat().st_size}


def run(root: Path, case: dict) -> dict:
    process = psutil.Process()
    start = time.perf_counter()
    fabric = cfabric.Fabric(locations=str(root / "tf"), silent="deep")
    api = fabric.openMapped(str(root / "graph.cfr"))
    opened = (time.perf_counter() - start) * 1000
    rss = process.memory_info().rss
    samples = []
    digest = None
    for i in range(1 + case["warmup"] + case["iterations"]):
        before = resource.getrusage(resource.RUSAGE_SELF)
        start = time.perf_counter()
        rows = list(api.S.search(case["template"], silent="deep"))
        elapsed = (time.perf_counter() - start) * 1000
        after = resource.getrusage(resource.RUSAGE_SELF)
        sample = {"wallMs": elapsed, "userMs": (after.ru_utime - before.ru_utime) * 1000,
                  "systemMs": (after.ru_stime - before.ru_stime) * 1000,
                  "rssBytes": process.memory_info().rss,
                  "peakBytes": after.ru_maxrss * (1 if sys.platform == "darwin" else 1024),
                  "majorFaults": after.ru_majflt - before.ru_majflt}
        if i == 0 or i > case["warmup"]:
            samples.append(sample)
        if len(rows) != case["expected"]:
            raise ValueError(f'Expected {case["expected"]} tuples, received {len(rows)}')
        # Sort outside the clock; keep duplicate tuples and the order of variables.
        normalized = json.dumps(sorted(rows), separators=(",", ":")).encode()
        actual = hashlib.sha256(normalized).hexdigest()
        if digest is not None and actual != digest:
            raise ValueError("Inconsistent Context-Fabric tuples")
        digest = actual
        del rows, normalized
    return {"openMs": opened, "openRssBytes": rss, "first": samples[0],
            "samples": samples[1:], "digest": digest}


if __name__ == "__main__":
    operation, directory = sys.argv[1:]
    action = {"prepare": prepare, "run": run}[operation]
    result = action(Path(directory), json.load(sys.stdin))
    print(json.dumps({**result, "version": cfabric.VERSION, "python": sys.version.split()[0]}))
