import { loadTiers } from "../src/router/tiers.js"
import { loadCentroids } from "../src/router/semantic.js"
import { gate } from "../src/router/gate.js"
import { route } from "../src/router/index.js"
import { loadJudgeConfig, buildMessages, optionLogprobs, softmax } from "../src/router/judge.js"
import { normalizeTopLogprobs } from "../src/judge-client.js"

// Smoke test: [A] GATE deterministico (no rete),
//             [B] route() con solo SEMANTIC (richiede embed),
//             [C] JUDGE offline: prompt + scoring su logprob finti (no rete),
//             [D] route() completo col JUDGE (richiede llama-judge).
let failures = 0

function check(name, cond) {
  const ok = (!!cond)
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`)
  if (!ok) {
    failures++
  }
}

function names(tiers) {
  return (tiers.map((t) => (t.name)).sort().join(","))
}

const tiers = loadTiers()

// --- [A] GATE — deterministico, nessuna rete ---
console.log("\n[A] GATE (deterministico)")

// 1. testo corto → tutti i tier fattibili
{
  const msgs = [{ role: "user", content: "che ore sono" }]
  const { feasible } = gate(msgs, tiers)
  check("testo corto → tutti i tier", (names(feasible) === "tier-0,tier-1,tier-2"))
}

// 2. payload enorme → tier-0 (ctx 8192) escluso
{
  const big = ("parola ".repeat(9000))
  const { feasible, tokens } = gate([{ role: "user", content: big }], tiers)
  check(`payload enorme (${tokens} tok) → niente tier-0`, (!names(feasible).includes("tier-0")))
}

// 3. allegato immagine → solo tier-2 (unico con modalità image)
{
  const msgs = [{
    role: "user",
    content: [
      { type: "text", text: "descrivi questa immagine" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }
    ]
  }]
  const { feasible } = gate(msgs, tiers)
  check("immagine → solo tier-2", (names(feasible) === "tier-2"))
}

// --- [B] route() completo / SEMANTIC — richiede llama-embed + centroidi ---
console.log("\n[B] Route completo / SEMANTIC (richiede llama-embed + centroids)")

const centroids = loadCentroids()
if (!centroids) {
  console.log("  SKIP  centroids.json assente (lancia build-centroids)")
} else {
  const examples = [
    "che ore sono",
    "traduci buongiorno in tedesco",
    "refactora questa funzione e aggiungi i test",
    "progetta un'architettura a microservizi per ingestione real-time"
  ]
  for (const content of examples) {
    // route() non lancia piu': se l'embed e' giu' la trace riporta stage "default"
    const { tier, trace } = await route({ messages: [{ role: "user", content }] }, { tiers, centroids, judgeConfig: null })
    if (trace.stage !== "semantic") {
      console.log(`  SKIP  embed non raggiungibile: ${trace.semantic.error}`)
      break
    }
    console.log(`  → [${tier.name}]  "${content}"`)
  }
}

// --- [C] JUDGE offline — prompt e scoring, nessuna rete ---
console.log("\n[C] JUDGE offline (prompt + scoring)")
const judgeConfig = loadJudgeConfig()

function near(a, b) {
  return (Math.abs(a - b) < 1e-9)
}

// 1. le opzioni del prompt sono SOLO i tier fattibili
{
  const feasible = tiers.filter((t) => (t.name !== "tier-0"))
  const [system, user] = buildMessages([{ role: "user", content: "ciao" }], feasible, 3, judgeConfig)
  check("prompt: 2 opzioni (A, B) se tier-0 escluso", (system.content.includes("B)") && !system.content.includes("C)")))
  check("prompt: lettere ammesse A/B", user.content.includes("(A/B)"))
}

// 2. "A" e " A" si sommano, le probabilita' sommano a 1
{
  const top = [
    { token: "A", logprob: Math.log(0.5) },
    { token: " A", logprob: Math.log(0.1) },
    { token: "B", logprob: Math.log(0.3) },
    { token: "Il", logprob: Math.log(0.05) }
  ]
  const lps = optionLogprobs(top, 2)
  check("logsumexp delle varianti: p(A) = 0.6", near(Math.exp(lps[0]), 0.6))
  const probs = softmax(lps, 1.0)
  check("softmax ristretta: p(A) = 2/3", near(probs[0], (0.6 / 0.9)))
  check("probabilita' sommano a 1", near(probs.reduce((a, b) => (a + b), 0), 1))

  // opzione assente dai top-K → floor = logprob del K-esimo token
  const withMissing = optionLogprobs(top, 3)
  check("opzione mancante → floor al K-esimo token", near(withMissing[2], Math.log(0.05)))

  // temperatura > 1 appiattisce la distribuzione
  check("T=2 appiattisce", (softmax(lps, 2.0)[0] < probs[0]))
}

// 3. entrambi i formati di risposta di llama.cpp
{
  const nuovo = normalizeTopLogprobs({ completion_probabilities: [{ top_logprobs: [{ token: "B", logprob: -2 }, { token: "A", logprob: -0.1 }] }] })
  const vecchio = normalizeTopLogprobs({ completion_probabilities: [{ probs: [{ tok_str: "A", prob: 0.9 }] }] })
  check("formato nuovo (top_logprobs), ordinato", (nuovo[0].token === "A"))
  check("formato vecchio (probs)", (near(vecchio[0].logprob, Math.log(0.9))))
}

// --- [D] route() completo col JUDGE — richiede llama-judge ---
console.log("\n[D] Route completo / JUDGE (richiede llama-judge)")
{
  const examples = [
    "che ore sono",
    "refactora questa funzione e aggiungi i test",
    "progetta un'architettura a microservizi per ingestione real-time"
  ]
  for (const content of examples) {
    const { tier, trace } = await route({ messages: [{ role: "user", content }] }, { tiers, centroids, judgeConfig })
    if (trace.stage !== "judge") {
      console.log(`  SKIP  judge non raggiungibile: ${trace.judge.error}`)
      break
    }
    const sum = Object.values(trace.judge.probs).reduce((a, b) => (a + b), 0)
    check(`[${tier.name}] p=${trace.judge.confidence.toFixed(2)} ${trace.judge.ms}ms  "${content}"`, near(sum, 1))
  }
}

console.log(`\n${failures === 0 ? "OK" : ("FALLITI: " + failures)}`)
process.exit(failures === 0 ? 0 : 1)
