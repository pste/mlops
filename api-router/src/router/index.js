import { gate } from "./gate.js"
import { semantic } from "./semantic.js"
import { judge } from "./judge.js"

// Sceglie il tier finale = il piu' economico FATTIBILE con order >= preferito.
// E' il max(GATE,SEMANTIC): il gate puo' aver gia' escluso il tier preferito (payload
// troppo grosso), quindi si sale al primo fattibile sopra la soglia.
function decide(feasible, preferredOrder) {
  const sorted = [...feasible].sort((a, b) => (a.order - b.order))
  const targetOrder = Math.max(preferredOrder, sorted[0].order)
  const chosen = sorted.find((tier) => (tier.order >= targetOrder))
  return (chosen || sorted[sorted.length - 1])
}

// Misura la durata di una fase asincrona e la aggiunge al risultato.
async function timed(fn) {
  const started = Date.now()
  const result = await fn()
  return { ...result, ms: (Date.now() - started) }
}

// Promise.allSettled → oggetto per la trace ({...valore} oppure {error}).
function settledTrace(settled) {
  if (settled.status === "fulfilled") {
    return (settled.value)
  }
  return { error: settled.reason.message }
}

// Policy sull'incertezza: se il JUDGE non e' abbastanza sicuro si sale di un
// tier. Il costo dell'errore e' asimmetrico: sotto-instradare (risposta scadente)
// costa piu' che sovra-instradare (qualche token pagato in piu').
function escalateIfUnsure(preferred, confidence, feasible, minConf) {
  if (confidence >= minConf) {
    return { tier: preferred, escalated: false }
  }
  const above = feasible.find((tier) => (tier.order > preferred.order))
  return { tier: (above || preferred), escalated: (!!above) }
}

// Orchestra la decisione: ① GATE → ② JUDGE (SEMANTIC in shadow e come fallback) → ③ max.
// Ritorna { tier, trace }: il .model del tier va passato a LiteLLM, la trace va nel log.
export async function route(body, { tiers, centroids, judgeConfig }) {
  const messages = (body.messages || [])

  // ① GATE
  const { feasible, text, tokens } = gate(messages, tiers)
  if (feasible.length === 0) {
    // Nessun tier regge il payload: ripiego sul piu' capiente.
    const tier = tiers[tiers.length - 1]
    return { tier, trace: { stage: "gate-overflow", tokens, chosen: tier.name } }
  }

  // ② JUDGE e SEMANTIC partono insieme: SEMANTIC gira sempre (shadow) per
  // confrontare le due decisioni, e fa da fallback se il JUDGE fallisce.
  const [judgeSettled, semanticSettled] = await Promise.allSettled([
    (judgeConfig ? judge(messages, feasible, tokens, judgeConfig) : Promise.reject(new Error("disabilitato"))),
    (centroids ? timed(() => (semantic(text, centroids))) : Promise.reject(new Error("centroidi assenti")))
  ])

  const trace = {
    tokens,
    feasible: feasible.map((t) => (t.name)),
    judge: settledTrace(judgeSettled),
    semantic: settledTrace(semanticSettled)
  }

  let preferred = feasible[0]
  if (judgeSettled.status === "fulfilled") {
    const { tier: name, confidence, minConf } = judgeSettled.value
    const policy = escalateIfUnsure(feasible.find((t) => (t.name === name)), confidence, feasible, minConf)
    preferred = policy.tier
    trace.stage = "judge"
    trace.escalated = policy.escalated
  } else if (semanticSettled.status === "fulfilled") {
    preferred = (tiers.find((t) => (t.name === semanticSettled.value.tier)) || feasible[0])
    trace.stage = "semantic"
  } else {
    // Nessun segnale semantico: tier fattibile minimo.
    trace.stage = "default"
  }

  // ③ Decisione
  const tier = decide(feasible, preferred.order)
  trace.chosen = tier.name
  return { tier, trace }
}
