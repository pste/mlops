# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=2.0"]
# ///
"""Eval del router: JUDGE vs SEMANTIC (centroidi) sullo stesso dataset etichettato.

Chiama il dry-run POST /v1/route (nessun forward a LiteLLM), salva le trace grezze
in eval/results/<modello>.jsonl (input di calibrate.py) e stampa il report.

Uso:  uv run eval/run.py [--router http://localhost:8000] [--data eval/data/routing.labeled.jsonl]
"""
import argparse
import json
import urllib.request
from pathlib import Path

import numpy as np

from common import (TIERS, asymmetric_cost, balanced_accuracy, confusion, ece, load_jsonl,
                    order, write_jsonl)

HERE = Path(__file__).parent


def route(router, text):
    payload = json.dumps({"messages": [{"role": "user", "content": text}]}).encode()
    request = urllib.request.Request(f"{router}/v1/route", data=payload,
                                     headers={"content-type": "application/json"})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read())


def report(name, labels, preds):
    print(f"\n== {name}")
    print(f"  balanced accuracy : {balanced_accuracy(labels, preds):.3f}")
    print(f"  costo asimmetrico : {asymmetric_cost(labels, preds):.3f}  (under x3, over x1; 0 = perfetto)")
    print("  confusion (righe = etichetta, colonne = predetto):")
    print("            " + "  ".join(f"{t:>6}" for t in TIERS))
    for tier, row in zip(TIERS, confusion(labels, preds)):
        print(f"    {tier:>6}  " + "  ".join(f"{v:>6}" for v in row))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--router", default="http://localhost:8000")
    parser.add_argument("--data", default=str(HERE / "data" / "routing.labeled.jsonl"))
    args = parser.parse_args()

    rows = []
    for item in load_jsonl(args.data):
        result = route(args.router, item["text"])
        rows.append({"text": item["text"], "label": item["label"], **result})

    judged = [r for r in rows if r["trace"].get("stage") == "judge"]
    if not judged:
        raise SystemExit("nessuna decisione del JUDGE: llama-judge e' su?")

    model = judged[0]["trace"]["judge"]["model"]
    out = HERE / "results" / f"{model}.jsonl"
    write_jsonl(out, rows)
    print(f"{len(rows)} righe, {len(judged)} decise dal JUDGE, modello {model}  →  {out}")

    labels = [r["label"] for r in judged]
    report("JUDGE (argmax)", labels, [r["trace"]["judge"]["tier"] for r in judged])
    report("JUDGE + policy (escalation su incertezza) = scelta finale", labels,
           [r["trace"]["chosen"] for r in judged])

    with_semantic = [r for r in judged if "tier" in r["trace"]["semantic"]]
    if with_semantic:
        report("SEMANTIC (centroidi, shadow)", [r["label"] for r in with_semantic],
               [r["trace"]["semantic"]["tier"] for r in with_semantic])

    # calibrazione e latenza (solo righe con tutti e 3 i tier fattibili)
    full = [r for r in judged if len(r["trace"]["judge"]["probs"]) == len(TIERS)]
    probs = [[r["trace"]["judge"]["probs"][t] for t in TIERS] for r in full]
    print(f"\n  ECE JUDGE         : {ece(probs, [order(r['label']) for r in full]):.3f}")
    latencies = [r["trace"]["judge"]["ms"] for r in judged]
    print(f"  latenza JUDGE     : p50 {np.percentile(latencies, 50):.0f} ms, "
          f"p95 {np.percentile(latencies, 95):.0f} ms")


if __name__ == "__main__":
    main()
