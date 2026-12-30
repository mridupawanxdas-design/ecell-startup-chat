import { once } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import express, { type Response } from "express";
import helmet from "helmet";
import { parseEmbedOrigins } from "./embed-policy.js";
import { rateLimit } from "express-rate-limit";
import { ProviderError, complete, geminiKeys, generationRoutes, type GContent } from "./llm.js";
import { isUnconfirmedReply, normalizeEventMentions, parseGroundedDraft, quickCourtesyReply, unconfirmedReply, verifiedReply, verifiedUnavailableReply, VERIFY_SYSTEM, withoutCitationMarkers } from "./grounding.js";
import { buildIndex, createRetriever, publishedCompetitionAnswer, publishedEventOverview, publishedRegistrationNextStep, publishedRosterAnswer, publishedTeamDeviceAnswer } from "./retrieval.js";

const keys = geminiKeys();
const routes = generationRoutes();
const preview = !routes.length && process.env.ECELL_PREVIEW === "1";
const system = readFileSync("src/system-prompt.md", "utf8").trim();
if (!system || Buffer.byteLength(system, "utf8") > 7000) throw new Error("The system prompt must be 1–7000 UTF-8 bytes.");
const retrieval = createRetriever(keys);
const app = express();
app.disable("x-powered-by");
const proxyHops = Number(process.env.TRUST_PROXY_HOPS || 0);
if (Number.isInteger(proxyHops) && proxyHops > 0) app.set("trust proxy", proxyHops);
const embedOrigins = parseEmbedOrigins(process.env.ECELL_EMBED_ORIGINS);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      "frame-ancestors": ["'self'", ...embedOrigins],
      "img-src": ["'self'"],
      "font-src": ["'self'"],
      "upgrade-insecure-requests": null,
    },
  },
  // X-Frame-Options cannot express an origin allowlist. When embedding is
  // enabled, use the exact CSP frame-ancestors allowlist instead.
  xFrameOptions: embedOrigins.length > 0 ? false : undefined,
  strictTransportSecurity: process.env.NODE_ENV === "production" ? undefined : false,
}));
app.use(express.static(resolve("dist/public"), { maxAge: 0 }));
app.get("/api/health", (_req, res) => {
  res.set("Cache-Control", "no-store").json({
    ready: routes.length > 0, generationRoutes: routes.length, preview,
    vectorIndex: retrieval.indexed(), sections: retrieval.count, vectors: retrieval.vectorCount(),
    geminiVectorIndex: retrieval.neuralIndexed(),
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
    const content = userTurn ? turn.content : withoutCitationMarkers(turn.content);
    if (!content.trim()) return null;
    history.push({ role: userTurn ? "user" : "model", parts: [{ text: content }] });
  }
  return { message: body.message.trim(), history };
}

let active = 0;
app.post("/api/chat", async (req, res) => {
  const parsedChat = parseChat(req.body);
  if (!parsedChat) {
    res.status(400).json({ message: "Send a question of up to 2,000 characters." });
    return;
  }
  const chat = parsedChat;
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
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Kolkata" }).format(new Date());
    const priorQuestions: string[] = [];
    let priorAnswer = "";
    for (let index = chat.history.length - 2; index >= 0; index -= 2) {
      const question = chat.history[index].parts[0].text;
      const answer = chat.history[index + 1].parts[0].text;
      if (quickCourtesyReply(question)) continue;
      priorQuestions.push(question.slice(0, 250));
      if (isUnconfirmedReply(answer)) continue;
      priorAnswer = answer;
      break;
    }
    const previous = priorQuestions.length ? { question: priorQuestions.join("\n"), answer: priorAnswer } : undefined;
    const directAnswer = quickCourtesyReply(chat.message) ?? publishedRosterAnswer(chat.message, today) ??
      publishedCompetitionAnswer(chat.message, previous) ?? publishedEventOverview(chat.message) ??
      publishedRegistrationNextStep(chat.message, previous) ?? publishedTeamDeviceAnswer(chat.message, previous);
    if (directAnswer) {
      startStream();
      await send({ type: "delta", text: directAnswer });
      await send({ type: "done" });
      return;
    }
    const resolvedQuestion = normalizeEventMentions(chat.message);
    const sources = await retrieval.search(resolvedQuestion, previous, signal);
    if (preview) {
      startStream();
      await send({ type: "delta", text: unconfirmedReply(chat.message, "", previous) });
      await send({ type: "done" });
      return;
    }
    async function groundedAttempt(notes: typeof sources, retry: boolean) {
      const contents: GContent[] = [...chat.history, {
        role: "user",
        parts: [{ text: JSON.stringify({
          today,
          question: resolvedQuestion,
          previous,
          references: notes.map(({ title, verified, text }, index) => ({ number: index + 1, title, verified, text })),
        }) }],
      }];
      const instructions = retry ? system +
        "\n\nCheck every supplied record. Use separate verbatim quotes for facts from different records. Return any requested fact you can confirm, even if another detail is missing." : system;
      let generated: string;
      try {
        generated = await complete(routes, instructions, contents,
          AbortSignal.any([signal, AbortSignal.timeout(retry ? 12_000 : 24_000)]),
          { maxTokens: 1600, temperature: 0.15 });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ProviderError && error.blocked) throw error;
        console.warn("Grounded draft unavailable", { retry });
        return { answer: unconfirmedReply(chat.message, "", previous), accepted: false };
      }
      const draft = parseGroundedDraft(generated, notes);
      const fallback = unconfirmedReply(chat.message, draft.language, previous, "missing" in draft ? draft.missing : undefined);
      if (!("answer" in draft)) {
        console.info("Chat draft had no usable answer", { retry, references: notes.length });
        return { answer: fallback, accepted: false, unavailableReply: draft.unavailableReply, language: draft.language };
      }
      try {
        const verdict = await complete(routes, VERIFY_SYSTEM, [{
          role: "user",
          parts: [{ text: JSON.stringify({
            today, question: resolvedQuestion, previous, references: notes.map(({ title }) => title),
            answer: draft.answer,
            mode: "casual" in draft ? "casual" : "factual",
            evidence: "evidence" in draft ? draft.evidence : [],
          }) }],
        }], AbortSignal.any([signal, AbortSignal.timeout(retry ? 9_000 : 13_000)]),
        { maxTokens: 40, temperature: 0 });
        const answer = verifiedReply(draft, verdict, chat.message, previous);
        if (answer === fallback) console.info("Chat draft did not pass verification", { retry });
        return { answer, accepted: answer !== fallback };
      } catch {
        signal.throwIfAborted();
        console.warn("Grounding verification unavailable", { retry });
        return { answer: fallback, accepted: false };
      }
    }

    const first = await groundedAttempt(sources.slice(0, 6), false);
    const result = first.accepted || sources.length === 0 ? first : await groundedAttempt(sources, true);
    let answer = result.answer;
    const proposed = result.unavailableReply ? result : first;
    if (!result.accepted && proposed.unavailableReply) {
      try {
        const verdict = await complete(routes, VERIFY_SYSTEM, [{
          role: "user", parts: [{ text: JSON.stringify({
            today, question: resolvedQuestion, previous, mode: "unavailable", answer: proposed.unavailableReply,
            references: sources.map(({ title, text }) => ({ title, text })),
          }) }],
        }], AbortSignal.any([signal, AbortSignal.timeout(6500)]), { maxTokens: 20, temperature: 0 });
        answer = verifiedUnavailableReply(proposed.unavailableReply, verdict, chat.message, proposed.language ?? "", previous) ?? answer;
      } catch {
        if (disconnected.signal.aborted) return;
      }
    }
    startStream();
    await send({ type: "delta", text: answer });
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
if (process.env.ECELL_AUTO_INDEX === "1" && keys.length && !retrieval.neuralIndexed()) {
  void (async () => {
    for (const wait of [0, 5000, 15_000, 45_000]) {
      if (wait) await delay(wait, undefined, { ref: false });
      try {
        const count = await buildIndex();
        console.log("Vector index ready with " + count + " passages.");
        return;
      } catch (error) {
        console.warn("Gemini embeddings unavailable. Chat will use local vectors and keyword retrieval.", {
          providerStatus: error instanceof ProviderError ? error.status : undefined,
          errorType: error instanceof Error ? error.name : "Unknown",
        });
      }
    }
  })();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close(() => retrieval.close()));
}
