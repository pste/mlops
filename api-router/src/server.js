import Fastify from "fastify"
import { Readable } from "node:stream"
import { loadTiers } from "./router/tiers.js"
import { loadCentroids } from "./router/semantic.js"
import { loadJudgeConfig } from "./router/judge.js"
import { route } from "./router/index.js"
import { logDecision } from "./router/decision-log.js"
import { forward } from "./upstream.js"

const PORT = (process.env.PORT || 8000)
const HOST = (process.env.HOST || "0.0.0.0")

const fastify = Fastify({ logger: true })

// Caricati una volta all'avvio.
const tiers = loadTiers()
const centroids = loadCentroids()
if (!centroids) {
  fastify.log.warn("centroids.json assente: SEMANTIC disabilitato, lancia build-centroids")
}
const judgeConfig = loadJudgeConfig()
const routing = { tiers, centroids, judgeConfig }

// Header di debug: quale tier, quale fase ha deciso e con che confidenza.
function routerHeaders(reply, tier, trace) {
  reply.header("x-router-tier", tier.name)
  reply.header("x-router-stage", trace.stage)
  if (trace.judge && (trace.judge.confidence !== undefined)) {
    reply.header("x-router-confidence", trace.judge.confidence.toFixed(3))
  }
}

fastify.get("/health", async () => ({ status: "ok" }))

// Dry-run: ritorna la decisione e la trace senza inoltrare a LiteLLM.
// Serve all'eval (eval/run.py) e al debug; non scrive nel decision log.
fastify.post("/v1/route", async (request, reply) => {
  try {
    const { tier, trace } = await route(request.body, routing)
    return { tier: tier.name, trace }
  } catch (err) {
    return reply.code(502).send({ error: err.message, stage: "route" })
  }
})

fastify.post("/v1/chat/completions", async (request, reply) => {
  const body = request.body

  // Lo "stage" traccia a che punto siamo: in caso di errore lo riportiamo
  // al client cosi' si capisce subito QUALE hop ha fallito.
  let stage = "route"

  try {
    // ① decide il tier (GATE + JUDGE, SEMANTIC in shadow/fallback)
    const { tier: chosen, trace } = await route(body, routing)
    request.log.info({ tier: chosen.name, stage: trace.stage, model: chosen.model }, "tier scelto")
    logDecision(trace, request.log)
    routerHeaders(reply, chosen, trace)

    // ② inoltra a LiteLLM col model giusto
    stage = "forward"
    const upstream = await forward({ ...body, model: chosen.model })

    // Se LiteLLM risponde con errore, propaga status e corpo leggibile
    // (niente streaming di un body d'errore: lo restituiamo per intero).
    if (!upstream.ok) {
      const text = await upstream.text()
      request.log.error({ status: upstream.status, body: text }, "errore da LiteLLM")
      return reply.code(upstream.status).type("application/json").send(text)
    }

    // ③ passthrough del body (anche streaming SSE) cosi' com'e'
    stage = "stream"
    if (!upstream.body) {
      throw new Error("risposta upstream senza body")
    }
    reply.code(upstream.status)
    upstream.headers.forEach((value, key) => {
      if ((key !== "content-encoding") && (key !== "transfer-encoding")) {
        reply.header(key, value)
      }
    })
    return reply.send(Readable.fromWeb(upstream.body))
  } catch (err) {
    // Eccezione (embed irraggiungibile, LiteLLM down, body nullo, ...):
    // 502 con JSON {error, stage} invece di un 500 muto.
    request.log.error({ err, stage }, "richiesta fallita")
    return reply.code(502).type("application/json").send({ error: err.message, stage })
  }
})

try {
  await fastify.listen({ port: Number(PORT), host: HOST })
} catch (err) {
  fastify.log.error(err)
  process.exit(1)
}
