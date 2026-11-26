# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=2.0"]
# ///
"""Temperature scaling + scelta di minConf per il JUDGE, per UN modello.

Input: le trace salvate da run.py (eval/results/<modello>.jsonl), che contengono
i logprob GREZZI per opzione. Si cerca la temperatura T che minimizza la NLL:
  - k-fold per misurare onestamente l'ECE fuori campione (raw vs calibrato),
  - fit finale su tutto il dataset,
poi si sceglie minConf minimizzando il costo asimmetrico della policy di escalation.
Il temperature scaling non cambia mai l'argmax: cambia solo QUANTO il modello e' sicuro.

Uso:  uv run eval/calibrate.py eval/results/Qwen3.5-4B-Q4_K_M.gguf.jsonl [--write]
"""
import argparse
import json
from datetime import date
from pathlib import Path

import numpy as np

from common import TIERS, asymmetric_cost, ece, escalate, load_jsonl, nll, order, softmax

CONFIG = Path(__file__).parent.parent / "api-router" / "config" / "judge.json"
TEMPERATURES = np.logspace(-1, 1, 81)       # da 0.1 a 10
MIN_CONFS = np.round(np.arange(0.0, 0.95, 0.05), 2)
FOLDS = 5


def fit_temperature(logprobs, labels_idx):
    losses = [nll(softmax(logprobs, t), labels_idx) for t in TEMPERATURES]
    return float(TEMPERATURES[int(np.argmin(losses))])


def out_of_fold_ece(logprobs, labels_idx):
    """ECE raw vs calibrato, misurato su fold mai visti dalla fit."""
    rng = np.random.default_rng(0)
    folds = np.array_split(rng.permutation(len(labels_idx)), FOLDS)
    raw = np.zeros_like(logprobs)
    calibrated = np.zeros_like(logprobs)
    for test in folds:
        train = np.setdiff1d(np.arange(len(labels_idx)), test)
        t = fit_temperature(logprobs[train], labels_idx[train])
        raw[test] = softmax(logprobs[test], 1.0)
        calibrated[test] = softmax(logprobs[test], t)
    return ece(raw, labels_idx), ece(calibrated, labels_idx)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("results")
    parser.add_argument("--write", action="store_true", help="scrive T e minConf in judge.json")
    args = parser.parse_args()

    rows = [r for r in load_jsonl(args.results)
            if r["trace"].get("stage") == "judge" and len(r["trace"]["judge"]["logprobs"]) == len(TIERS)]
    model = rows[0]["trace"]["judge"]["model"]
    logprobs = np.array([[r["trace"]["judge"]["logprobs"][t] for t in TIERS] for r in rows])
    labels = [r["label"] for r in rows]
    labels_idx = np.array([order(label) for label in labels])

    ece_raw, ece_cal = out_of_fold_ece(logprobs, labels_idx)
    temperature = fit_temperature(logprobs, labels_idx)
    probs = softmax(logprobs, temperature)

    print(f"modello {model}, {len(rows)} righe")
    print(f"  T ottima          : {temperature:.3f}")
    print(f"  ECE out-of-fold   : raw {ece_raw:.3f}  →  calibrato {ece_cal:.3f}")

    print("\n  minConf   costo asimmetrico")
    costs = []
    for min_conf in MIN_CONFS:
        cost = asymmetric_cost(labels, escalate(probs, min_conf))
        costs.append(cost)
        print(f"    {min_conf:.2f}     {cost:.3f}")
    best_min_conf = float(MIN_CONFS[int(np.argmin(costs))])
    print(f"  → minConf scelto  : {best_min_conf:.2f}")

    if args.write:
        config = json.loads(CONFIG.read_text(encoding="utf-8"))
        config["calibration"][model] = {
            "temperature": round(temperature, 4),
            "minConf": best_min_conf,
            "n": len(rows),
            "eceRaw": round(ece_raw, 4),
            "eceCalibrated": round(ece_cal, 4),
            "fittedAt": date.today().isoformat()
        }
        CONFIG.write_text(json.dumps(config, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"\nscritto in {CONFIG} (riavvia api-router per caricarlo)")


if __name__ == "__main__":
    main()
