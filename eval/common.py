"""Funzioni condivise da run.py e calibrate.py: I/O JSONL, softmax, metriche."""
import json
from pathlib import Path

import numpy as np

TIERS = ["tier-0", "tier-1", "tier-2"]

# Costo asimmetrico per "salto" di tier: sotto-instradare (risposta scadente)
# costa piu' che sovra-instradare (token pagati in piu').
UNDER_COST = 3.0
OVER_COST = 1.0


def load_jsonl(path):
    lines = Path(path).read_text(encoding="utf-8").splitlines()
    return [json.loads(line) for line in lines if line.strip()]


def write_jsonl(path, rows):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    text = "\n".join(json.dumps(r, ensure_ascii=False) for r in rows)
    Path(path).write_text(text + "\n", encoding="utf-8")


def order(tier):
    return TIERS.index(tier)


def softmax(logprobs, temperature):
    """Softmax per riga con temperature scaling (stessa formula di judge.js)."""
    scaled = np.asarray(logprobs, dtype=float) / temperature
    scaled = scaled - scaled.max(axis=1, keepdims=True)
    exp = np.exp(scaled)
    return exp / exp.sum(axis=1, keepdims=True)


def balanced_accuracy(labels, preds):
    """Media delle recall per classe: non premia chi spara sempre la classe piu' frequente."""
    recalls = []
    for tier in TIERS:
        idx = [i for i, label in enumerate(labels) if label == tier]
        if idx:
            recalls.append(np.mean([preds[i] == tier for i in idx]))
    return float(np.mean(recalls))


def asymmetric_cost(labels, preds):
    """Costo medio per richiesta: UNDER_COST per tier sotto, OVER_COST per tier sopra."""
    total = 0.0
    for label, pred in zip(labels, preds):
        gap = order(pred) - order(label)
        if gap < 0:
            total += (-gap) * UNDER_COST
        else:
            total += gap * OVER_COST
    return total / len(labels)


def confusion(labels, preds):
    matrix = np.zeros((len(TIERS), len(TIERS)), dtype=int)
    for label, pred in zip(labels, preds):
        matrix[order(label), order(pred)] += 1
    return matrix


def ece(probs, labels_idx, bins=10):
    """Expected Calibration Error sulla confidenza (probabilita' dell'argmax).
    0 = quando il modello dice "80%" ha ragione l'80% delle volte."""
    probs = np.asarray(probs)
    conf = probs.max(axis=1)
    correct = probs.argmax(axis=1) == np.asarray(labels_idx)
    edges = np.linspace(0.0, 1.0, bins + 1)
    total = 0.0
    for lo, hi in zip(edges[:-1], edges[1:]):
        mask = (conf > lo) & (conf <= hi)
        if mask.any():
            total += mask.mean() * abs(conf[mask].mean() - correct[mask].mean())
    return float(total)


def nll(probs, labels_idx):
    """Negative log-likelihood media: la loss che il temperature scaling minimizza."""
    picked = np.asarray(probs)[np.arange(len(labels_idx)), labels_idx]
    return float(-np.mean(np.log(np.clip(picked, 1e-12, 1.0))))


def escalate(probs, min_conf):
    """Stessa policy di index.js: se max p < min_conf si sale di un tier (se esiste)."""
    preds = []
    for row in probs:
        best = int(np.argmax(row))
        if row[best] < min_conf:
            best = min(best + 1, len(TIERS) - 1)
        preds.append(TIERS[best])
    return preds
