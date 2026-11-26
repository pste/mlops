import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { createHash } from "node:crypto"
import { contentText } from "./gate.js"
import { applyTemplate, firstTokenLogprobs } from "../judge-client.js"

// JUDGE: decisore "Jev-like" (tecnica di SemIf-OpenJev portata su llama.cpp).
// Un LLM congelato legge (state, question, options) e fa UN forward pass:
// si legge la distribuzione del primo token ristretta alle lettere delle opzioni.
// Niente generazione, niente parsing di JSON, opzioni definite a runtime
// (le "description" dei tier): cambiare i tier non richiede alcun training.

const __dirname = dirname(fileURLToPath(import.meta.url))
const configPath = join(__dirname, "../../config/judge.json")

const LETTERS = ["A", "B", "C", "D", "E", "F", "G", "H"]
const JUDGE_MODEL = (process.env.JUDGE_MODEL || "default")

export function loadJudgeConfig() {
  return (JSON.parse(readFileSync(configPath, "utf-8")))
}

// Calibrazione per il modello in uso (fittata da eval/calibrate.py):
// temperatura T e soglia minConf; se il modello non ha la sua, vale "default".
export function calibrationFor(config, model) {
  const calib = (config.calibration[model] || config.calibration.default)
  return {
    temperature: calib.temperature,
    minConf: (calib.minConf ?? config.minConf)
  }
}

// L'ultimo messaggio utente e' lo "state" da giudicare: system prompt e storia
// vengono ridotti a metadati, non mescolati al testo (era un limite dei centroidi).
function lastUserText(messages) {
  const users = messages.filter((m) => (m.role === "user"))
  if (users.length === 0) {
    return ("")
  }
  return (contentText(users[users.length - 1].content))
}

// Costruisce i messaggi chat del decisore. Il messaggio system dipende solo dai
// tier fattibili: e' lo stesso per molte richieste → prefisso riusato in KV cache
// (l'equivalente della modalita' "shared" di SemIf, gratis con cache_prompt).
export function buildMessages(messages, feasible, tokens, config) {
  const options = feasible.map((tier, i) => (`${LETTERS[i]}) ${tier.description}`))
  const system = [
    config.instructions,
    "",
    `Domanda: ${config.question}`,
    "",
    "Opzioni:",
    ...options
  ].join("\n")

  const text = lastUserText(messages).slice(0, config.maxChars)
  const hasSystem = messages.some((m) => (m.role === "system"))
  const meta = `token totali: ${tokens}, messaggi: ${messages.length}, system prompt: ${hasSystem ? "si" : "no"}`
  const user = [
    "Richiesta:",
    "<<<",
    text,
    ">>>",
    `Contesto: ${meta}`,
    "",
    `Lettera (${LETTERS.slice(0, feasible.length).join("/")}):`
  ].join("\n")

  return ([
    { role: "system", content: system },
    { role: "user", content: user }
  ])
}

function logSumExp(values) {
  const max = Math.max(...values)
  const sum = values.reduce((acc, v) => (acc + Math.exp(v - max)), 0)
  return (max + Math.log(sum))
}

// Dai top-K logprob del primo token → logprob "grezzo" per opzione.
// Piu' token possono rappresentare la stessa lettera ("A", " A"): si sommano
// in log-space (logsumexp). Una lettera assente dai top-K vale al piu' quanto
// il K-esimo token: usiamo quello come floor (stima per eccesso, conservativa).
export function optionLogprobs(top, count) {
  const floor = (top.length > 0 ? top[top.length - 1].logprob : -50)
  const result = []

  for (let i = 0; i < count; i++) {
    const matches = top.filter((t) => (t.token.trim() === LETTERS[i])).map((t) => (t.logprob))
    result.push(matches.length > 0 ? logSumExp(matches) : floor)
  }
  return (result)
}

// Softmax ristretta alle opzioni, con temperature scaling.
// E' identica alla softmax sui soli logit delle lettere: logprob = logit - logZ,
// e la costante logZ si semplifica nella normalizzazione.
export function softmax(logprobs, temperature) {
  const scaled = logprobs.map((lp) => (lp / temperature))
  const z = logSumExp(scaled)
  return (scaled.map((s) => (Math.exp(s - z))))
}

// Esegue il JUDGE sui tier fattibili. Ritorna il tier piu' probabile e
// tutta la trace utile per eval e calibrazione (logprob grezzi compresi).
export async function judge(messages, feasible, tokens, config) {
  const started = Date.now()
  const chat = buildMessages(messages, feasible, tokens, config)
  const prompt = await applyTemplate(chat, config.timeoutMs)
  const top = await firstTokenLogprobs(prompt, config.topK, config.timeoutMs)

  const { temperature, minConf } = calibrationFor(config, JUDGE_MODEL)
  const logprobs = optionLogprobs(top, feasible.length)
  const probs = softmax(logprobs, temperature)

  let best = 0
  for (let i = 1; i < probs.length; i++) {
    if (probs[i] > probs[best]) {
      best = i
    }
  }

  const byTier = (values) => (Object.fromEntries(feasible.map((tier, i) => ([tier.name, values[i]]))))
  return {
    tier: feasible[best].name,
    confidence: probs[best],
    probs: byTier(probs),
    logprobs: byTier(logprobs),
    model: JUDGE_MODEL,
    temperature,
    minConf,
    promptHash: createHash("sha256").update(prompt).digest("hex").slice(0, 16),
    ms: (Date.now() - started)
  }
}
