import { countTokens } from "../tokenizer.js"

// Testo di UN messaggio (formato OpenAI): content puo' essere stringa oppure
// array di parti (text / image_url). Riusato anche dalla fase JUDGE (DRY).
export function contentText(content) {
  if (typeof content === "string") {
    return (content)
  }
  if (!Array.isArray(content)) {
    return ("")
  }
  const texts = content.filter((part) => (part.type === "text")).map((part) => (part.text))
  return (texts.join("\n"))
}

// Estrae il testo e le modalita' richieste dai messaggi.
function inspect(messages) {
  let text = ""
  const modalities = new Set(["text"])

  for (const msg of messages) {
    text += (contentText(msg.content) + "\n")
    if (Array.isArray(msg.content)) {
      if (msg.content.some((part) => (part.type === "image_url"))) {
        modalities.add("image")
      }
    }
  }

  return { text, modalities: [...modalities] }
}

// GATE (deterministico, calcolato per primo): ritorna i tier che reggono
// il payload per context-window e che supportano le modalita' richieste.
// Ritorna anche text e tokens, riusati a valle (DRY).
export function gate(messages, tiers) {
  const { text, modalities } = inspect(messages)
  const tokens = countTokens(text)

  const feasible = tiers.filter((tier) => {
    const fitsContext = (tokens <= tier.contextWindow)
    const fitsModality = modalities.every((m) => (tier.modalities.includes(m)))
    return (fitsContext && fitsModality)
  })

  return { feasible, text, tokens, modalities }
}
