// Client per il container del decisore (llama-server generativo, "llama-judge").
// Usato dalla fase JUDGE. Due endpoint nativi di llama.cpp:
//   /apply-template → applica il chat template DEL MODELLO caricato (niente ChatML a mano)
//   /completion     → un solo forward pass (n_predict: 1) con i top-K logprob del primo token
const JUDGE_URL = (process.env.JUDGE_URL || "http://llama-judge:8080")

async function post(path, payload, timeoutMs) {
  const res = await fetch(`${JUDGE_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs)
  })

  if (!res.ok) {
    throw new Error(`judge ${path}: HTTP ${res.status}`)
  }
  return (await res.json())
}

// Messaggi chat → prompt testuale. enable_thinking:false spegne il <think> dei
// modelli "reasoning" (Qwen3.x, Inkling): vogliamo la lettera come PRIMO token.
export async function applyTemplate(messages, timeoutMs) {
  const data = await post("/apply-template", {
    messages,
    chat_template_kwargs: { enable_thinking: false }
  }, timeoutMs)
  return (data.prompt)
}

// Un forward pass, nessuna generazione reale: ci interessa solo la distribuzione
// del primo token. post_sampling_probs:false → logprob dei logit grezzi (softmax
// sull'intero vocabolario), non quelli troncati dal sampler.
// cache_prompt:true → il prefisso comune (istruzioni + opzioni) resta in KV cache.
export async function firstTokenLogprobs(prompt, topK, timeoutMs) {
  const data = await post("/completion", {
    prompt,
    n_predict: 1,
    n_probs: topK,
    temperature: 0,
    cache_prompt: true,
    post_sampling_probs: false
  }, timeoutMs)
  return (normalizeTopLogprobs(data))
}

// Il formato della risposta e' cambiato tra le versioni di llama.cpp:
//   nuovo:  completion_probabilities[0].top_logprobs = [{token, logprob}]
//   vecchio: completion_probabilities[0].probs       = [{tok_str, prob}]
// Ritorna sempre [{token, logprob}] ordinati per logprob decrescente.
export function normalizeTopLogprobs(data) {
  const first = ((data.completion_probabilities || [])[0])
  if (!first) {
    throw new Error("judge: risposta senza completion_probabilities (n_probs ignorato?)")
  }

  let top = []
  if (Array.isArray(first.top_logprobs)) {
    top = first.top_logprobs.map((t) => ({ token: t.token, logprob: t.logprob }))
  } else if (Array.isArray(first.probs)) {
    top = first.probs.map((t) => ({ token: t.tok_str, logprob: Math.log(t.prob) }))
  }
  return (top.sort((a, b) => (b.logprob - a.logprob)))
}
