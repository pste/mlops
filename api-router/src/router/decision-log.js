import { appendFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const __dirname = dirname(fileURLToPath(import.meta.url))
const logPath = join(__dirname, "../../data/decisions.jsonl")

// Una riga JSON per decisione: JUDGE vs SEMANTIC (shadow), probabilita',
// latenze, hash del prompt e modello. E' la materia prima per l'A/B offline.
// Niente testo della richiesta: solo l'hash del prompt.
// Un errore di scrittura non deve mai far fallire una richiesta: lo si logga e basta.
export async function logDecision(trace, logger) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...trace })
  try {
    await appendFile(logPath, (line + "\n"))
  } catch (err) {
    logger.warn({ err }, "decision log non scrivibile")
  }
}
