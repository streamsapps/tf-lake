"""Conformance only: cardinality and digest of every Context-Fabric tuple for one template, untimed."""

import hashlib
import json
import sys
from pathlib import Path

import cfabric

if __name__ == "__main__":
    root = Path(sys.argv[1])
    case = json.load(sys.stdin)
    api = cfabric.Fabric(locations=str(root / "tf"), silent="deep").openMapped(str(root / "graph.cfr"))
    rows = sorted(api.S.search(case["template"], silent="deep"))
    digest = hashlib.sha256(json.dumps(rows, separators=(",", ":")).encode()).hexdigest()
    print(json.dumps({"count": len(rows), "digest": digest, "sample": [list(r) for r in rows[:3]],
                      "version": cfabric.VERSION}))
