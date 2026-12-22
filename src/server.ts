import { once } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import express, { type Response } from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { ProviderError, generate, geminiKeys, generationRoutes, type GContent } from "./llm.js";
import { buildIndex, createRetriever } from "./retrieval.js";

const keys = geminiKeys();
const routes = generationRoutes();
const preview = !routes.length && process.env.ECELL_PREVIEW === "1";
const system = readFileSync("src/system-prompt.md", "utf8").trim();
if (!system || Buffer.byteLength(system, "utf8") > 7000) throw new Error("The system prompt must be 1–7000 UTF-8 bytes.");
const retrieval = createRetriever(keys);
const numericCitation = /\[\s*(\d{1,2}(?:\s*,\s*\d{1,2})*)\s*\]/g;
const app = express();
app.disable("x-powered-by");
const proxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);
if (Number.isInteger(proxyHops) && proxyHops > 0) app.set("trust proxy", proxyHops);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      "img-src": ["'self'"],
      "font-src": ["'self'"],
      "upgrade-insecure-requests": null,
    },
  },
  strictTransportSecurity: process.env.NODE_ENV === "production" ? undefined : false,
}));
app.use(express.static(resolve("dist/public"), { maxAge: 0 }));
app.get("/api/health", (_req, res) => {
  res.set("Cache-Control", "no-store").json({
    ready: routes.length > 0, generationRoutes: routes.length, preview,
    vectorIndex: retrieval.indexed(), sections: retrieval.count,
  });
});
app.use("/api/chat", rateLimit({
  windowMs: 60_000,
  limit: 15,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ message: "Give it a minute, then send your question again." }),
}), express.json({ limit: "96kb" }));

function parseChat(body: unknown) {
  if (typeof body !== "object" || body === null || !("message" in body) ||
      typeof body.message !== "string" || !body.message.trim() || body.message.length > 2000) return null;
  const history: GContent[] = [];
  const turns = "history" in body ? body.history : [];
  if (!Array.isArray(turns) || turns.length > 10 || turns.length % 2 !== 0) return null;
  for (const [index, turn] of turns.entries()) {
    const userTurn = index % 2 === 0;
    if (!turn || turn.role !== (userTurn ? "user" : "assistant") ||
        typeof turn.content !== "string" || !turn.content.trim() || turn.content.length > (userTurn ? 2000 : 9000)) return null;
    const content = userTurn ? turn.content : turn.content.replace(numericCitation, "").trim();
    if (!content.trim()) return null;
    history.push({ role: userTurn ? "user" : "model", parts: [{ text: content }] });
  }
  return { message: body.message.trim(), history };
}

let active = 0;
app.post("/api/chat", async (req, res) => {
  const chat = parseChat(req.body);
  if (!chat) {
    res.status(400).json({ message: "Send a question of up to 2,000 characters." });
    return;
  }
  if (!routes.length && !preview) {
    res.status(503).json({ message: "The chat needs a model API key before it can reply." });
    return;
  }
  if (active >= 16) {
    res.status(503).json({ message: "Lots of questions coming in right now. Try again in a moment." });
    return;
  }
  active++;
  const disconnected = new AbortController();
  res.once("close", () => disconnected.abort());
  const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(70_000)]);
  let closeUpstream: (() => void) | undefined;
  async function send(event: object) {
    signal.throwIfAborted();
    if (!res.write(JSON.stringify(event) + "\n")) await once(res, "drain", { signal });
  }

  function startStream() {
    res.set({
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    });
  }

  try {
    const priorQuestion = chat.history.at(-2)?.parts[0]?.text;
    const priorAnswer = chat.history.at(-1)?.parts[0]?.text;
    const previous = priorQuestion && priorAnswer ? { question: priorQuestion, answer: priorAnswer } : undefined;
    const sources = await retrieval.search(chat.message, previous, signal);
    if (preview) {
      startStream();
      const matches = sources.slice(0, 2);
      const introduction = "**Preview mode** · Here’s what the research notes say.\n\n";
      const answer = matches.length
        ? introduction + matches.map(({ title, text }, index) => "### " + title + " [" + (index + 1) + "]\n\n" + text).join("\n\n")
        : "**Preview mode** · I couldn’t find a match in the notes. Try asking about DPIIT, funding in Assam, or the E-Cell team.";
      await send({ type: "delta", text: answer });
      await send({ type: "sources", sources: matches.map(({ title, source, verified }, index) =>
        ({ number: index + 1, title, url: source, verified })) });
      await send({ type: "done" });
      return;
    }
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Kolkata" }).format(new Date());
    const contents = [...chat.history, {
      role: "user" as const,
      parts: [{ text: JSON.stringify({
        today,
        question: chat.message,
        references: sources.map(({ title, verified, text }, index) => ({ number: index + 1, title, verified, text })),
      }) }],
    }];
    const answer = await generate(routes, system, contents, signal);
    closeUpstream = answer.close;
    startStream();
    let fullText = answer.first;
    try {
      await send({ type: "delta", text: answer.first });
      for await (const text of answer.stream) {
        fullText += text;
        await send({ type: "delta", text });
      }
    } finally {
      closeUpstream();
      await answer.stream.return(undefined).catch(() => {});
    }
    const citations = [...new Set([...fullText.matchAll(numericCitation)]
      .flatMap((match) => match[1].split(",").map(Number)))];
    const links = citations.flatMap((number) => {
      const source = sources[number - 1];
      return source ? [{ number, title: source.title, url: source.source, verified: source.verified }] : [];
    });
    if (links.length) await send({ type: "sources", sources: links });
    await send({ type: "done" });
  } catch (error) {
    if (!disconnected.signal.aborted) {
      const blocked = error instanceof ProviderError && error.blocked;
      const status = error instanceof ProviderError ? error.status : undefined;
      const message = blocked ? error.message : signal.aborted
        ? "That took too long. Give it another try."
        : "I couldn’t finish that reply. Give it another try in a moment.";
      if (!blocked) console.warn("Chat request failed", { providerStatus: status, timedOut: signal.aborted });
      if (res.headersSent) res.write(JSON.stringify({ type: "error", message }) + "\n");
      else res.status(blocked ? 422 : 503).json({ message });
    }
  } finally {
    closeUpstream?.();
    if (!res.destroyed) res.end();
    active--;
  }
});

app.use((error: { status?: number }, _req: express.Request, res: Response, next: express.NextFunction) => {
  if (res.headersSent) { next(error); return; }
  const status = error.status === 413 ? 413 : 400;
  res.status(status).json({ message: status === 413 ? "This conversation is too long to send." : "That request couldn’t be read." });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || "127.0.0.1";
const server = app.listen(port, host, () => console.log("E-Cell chat listening on http://" + host + ":" + port));
if (process.env.ECELL_AUTO_INDEX === "1" && keys.length && !retrieval.indexed()) {
  void buildIndex().then((count) => console.log("Vector index ready for " + count + " knowledge sections."))
    .catch(() => console.warn("Vector index unavailable. Chat will use keyword retrieval."));
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close(() => retrieval.close()));
}
