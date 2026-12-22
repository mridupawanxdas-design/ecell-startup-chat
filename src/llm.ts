import { setTimeout as delay } from "node:timers/promises";

export class ProviderError extends Error {
  constructor(public readonly status: number, message: string, public readonly blocked = false) {
    super(message);
    this.name = "ProviderError";
  }
}

export type GContent = {
  role: "user" | "model";
  parts: { text: string }[];
};

export function geminiKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  const keys = [env.GEMINI_API_KEY_1?.trim() || env.GEMINI_API_KEY?.trim(),
    env.GEMINI_API_KEY_2?.trim(), env.GEMINI_API_KEY_3?.trim()];
  return [...new Set(keys.filter((key): key is string => Boolean(key)))];
}

export async function withFailover<TAttempt, TResult>(
  attempts: TAttempt[],
  action: (attempt: TAttempt) => Promise<TResult>,
  signal?: AbortSignal,
  pause = (ms: number) => delay(ms, undefined, { signal }),
): Promise<TResult> {
  if (attempts.length === 0) throw new ProviderError(503, "Model credentials are missing.");
  let lastError = new ProviderError(503, "Models are unavailable.");
  for (let round = 0; round < 2; round++) {
    let transient = false;
    for (const attempt of attempts) {
      signal?.throwIfAborted();
      try {
        return await action(attempt);
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error instanceof ProviderError
          ? error : new ProviderError(502, "Model connection failed.");
        if (lastError.blocked) throw lastError;
        transient ||= lastError.status === 408 || lastError.status === 429 || lastError.status >= 500;
      }
    }
    if (!transient || round === 1) break;
    await pause(2500);
  }
  throw lastError;
}

const api = "https://generativelanguage.googleapis.com/v1beta/models/";
export const DIMENSIONS = 768;
export const DEFAULT_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_EMBEDDING = "gemini-embedding-2";
export const DEFAULT_OPENROUTER_MODEL = "nvidia/nemotron-3.5-lightning:free";

type Route = { provider: "gemini" | "openrouter"; model: string; key: string };

export function generationRoutes(env: NodeJS.ProcessEnv = process.env): Route[] {
  const model = env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  const routes: Route[] = geminiKeys(env).map((key) => ({ provider: "gemini", model, key }));
  const key = env.OPENROUTER_API_KEY?.trim();
  if (key) routes.push({ provider: "openrouter", model: env.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL, key });
  return routes;
}

async function post(url: string, auth: Record<string, string>, body: object, signal: AbortSignal) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ProviderError(response.status, "The provider rejected the request.");
  }
  return response;
}

export async function embed(
  keys: string[], model: string, texts: { text: string; title?: string }[],
  task: "RETRIEVAL_QUERY" | "RETRIEVAL_DOCUMENT", signal?: AbortSignal,
) {
  const versionTwo = model === "gemini-embedding-2";
  const requests = texts.map(({ text, title }) => ({
    model: "models/" + model,
    content: { parts: [{ text: !versionTwo ? text : task === "RETRIEVAL_QUERY"
      ? "task: search result | query: " + text : "title: " + (title ?? "none") + " | text: " + text }] },
    ...(versionTwo ? {} : { taskType: task, ...(title && task === "RETRIEVAL_DOCUMENT" ? { title } : {}) }),
    outputDimensionality: DIMENSIONS,
  }));
  return withFailover(keys, async (key) => {
    const timeout = AbortSignal.timeout(7500);
    const response = await post(api + encodeURIComponent(model) + ":batchEmbedContents",
      { "x-goog-api-key": key }, { requests },
      signal ? AbortSignal.any([timeout, signal]) : timeout);
    const data = await response.json() as { embeddings?: { values?: number[] }[] };
    const vectors = data.embeddings?.map((item) => item.values);
    if (!vectors || vectors.length !== texts.length || !vectors.every(
      (vector): vector is number[] => Array.isArray(vector) && vector.length === DIMENSIONS &&
        vector.every(Number.isFinite) && vector.some((value) => value !== 0),
    )) throw new ProviderError(502, "Gemini returned invalid embeddings.");
    return vectors.map((vector) => new Float32Array(vector));
  }, signal);
}

type GeminiEvent = {
  error?: object;
  promptFeedback?: { blockReason?: string };
  candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
};

export const OPENROUTER_EMBEDDING = "nvidia/nemotron-3.5-embed-1b:free";

export async function embedWithOpenRouter(key: string, input: string[], signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(20_000);
  const response = await post("https://openrouter.ai/api/v1/embeddings", { Authorization: "Bearer " + key },
    { model: OPENROUTER_EMBEDDING, input, encoding_format: "float" },
    signal ? AbortSignal.any([timeout, signal]) : timeout);
  const { data } = await response.json() as { data?: { index: number; embedding: number[] }[] };
  const ordered = data?.slice().sort((a, b) => a.index - b.index);
  if (!ordered || ordered.length !== input.length || !ordered.every(({ index, embedding }, position) =>
    index === position && Array.isArray(embedding) && embedding.length >= DIMENSIONS &&
    embedding.every(Number.isFinite) && embedding.slice(0, DIMENSIONS).some((value) => value !== 0))) {
    throw new ProviderError(502, "OpenRouter returned invalid embeddings.");
  }
  return ordered.map(({ embedding }) => new Float32Array(embedding.slice(0, DIMENSIONS)));
}

type OpenRouterEvent = {
  error?: { code?: string | number };
  choices?: { finish_reason?: string | null; delta?: { content?: string | null } }[];
};

function blockedAnswer() {
  return new ProviderError(422, "I couldn’t answer that as written. Try rephrasing your question.", true);
}

function decodeGemini(payload: string) {
  const event = JSON.parse(payload) as GeminiEvent;
  if (event.error) throw new ProviderError(502, "Gemini interrupted the response.");
  const candidate = event.candidates?.[0];
  const reason = candidate?.finishReason;
  if (event.promptFeedback?.blockReason || (reason && ["SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "RECITATION"].includes(reason))) {
    throw blockedAnswer();
  }
  const finished = reason === "STOP" || reason === "MAX_TOKENS";
  if (reason && !finished && reason !== "FINISH_REASON_UNSPECIFIED") {
    throw new ProviderError(502, "Gemini ended the response unexpectedly.");
  }
  const text = candidate?.content?.parts?.filter((part) => !part.thought).map((part) => part.text ?? "").join("");
  return { text, finished };
}

function decodeOpenRouter(payload: string) {
  if (payload === "[DONE]") return { finished: true };
  const event = JSON.parse(payload) as OpenRouterEvent;
  if (event.error) {
    const code = Number(event.error.code);
    const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : 502;
    throw new ProviderError(status, "OpenRouter interrupted the response.");
  }
  const choice = event.choices?.[0];
  const reason = choice?.finish_reason;
  if (reason === "content_filter") throw blockedAnswer();
  const finished = reason === "stop" || reason === "length";
  if (reason && !finished) throw new ProviderError(502, "OpenRouter ended the response unexpectedly.");
  return { text: choice?.delta?.content, finished };
}

async function* readStream(body: ReadableStream<Uint8Array>, provider: Route["provider"]) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffered += done ? decoder.decode() + "\n" : decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline).trimEnd();
        buffered = buffered.slice(newline + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        const event = provider === "gemini"
          ? payload === "[DONE]" ? { finished: true, text: undefined } : decodeGemini(payload)
          : decodeOpenRouter(payload);
        finished ||= event.finished;
        if (typeof event.text === "string" && event.text) yield event.text;
        if (payload === "[DONE]") return;
      }
      if (done) break;
    }
    if (!finished) throw new ProviderError(502, "The provider ended the response early.");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function generate(
  routes: Route[], system: string, contents: GContent[], signal: AbortSignal,
) {
  return withFailover(routes, (route) => openGeneration(route, system, contents, signal), signal);
}

async function openGeneration(
  { provider, key, model }: Route, system: string, contents: GContent[], signal: AbortSignal,
  { maxTokens = 1800, temperature = 0.45 }: { maxTokens?: number; temperature?: number } = {},
) {
  const controller = new AbortController();
  const attempt = AbortSignal.any([signal, controller.signal]);
  const deadline = setTimeout(() => controller.abort(), provider === "gemini" ? 9000 : 11000);
  let stream: AsyncGenerator<string> | undefined;
  try {
    const response = provider === "gemini" ? await post(
      api + encodeURIComponent(model) + ":streamGenerateContent?alt=sse", { "x-goog-api-key": key }, {
      contents,
      systemInstruction: { parts: [{ text: system }] },
      generationConfig: { maxOutputTokens: maxTokens, temperature,
        ...(model.startsWith("gemini-3") ? { thinkingConfig: { thinkingLevel: "minimal" } } : {}) },
    }, attempt) : await post("https://openrouter.ai/api/v1/chat/completions", { Authorization: "Bearer " + key }, {
      model,
      stream: true,
      max_tokens: maxTokens,
      temperature,
      reasoning: { enabled: false, exclude: true },
      messages: [
        { role: "system", content: system },
        ...contents.map(({ role, parts }) => ({
          role: role === "model" ? "assistant" : "user",
          content: parts.map(({ text }) => text).join("\n"),
        })),
      ],
    }, attempt);
    if (!response.body) throw new ProviderError(502, "The provider returned no response.");
    stream = readStream(response.body, provider);
    const first = await stream.next();
    if (first.done) throw new ProviderError(502, "The provider returned an empty response.");
    clearTimeout(deadline);
    return { first: first.value, stream, close: () => controller.abort() };
  } catch (error) {
    clearTimeout(deadline);
    controller.abort();
    await stream?.return(undefined).catch(() => {});
    throw error;
  }
}

export async function complete(
  routes: Route[], system: string, contents: GContent[], signal: AbortSignal,
  options?: { maxTokens?: number; temperature?: number },
) {
  return withFailover(routes, async (route) => {
    const response = await openGeneration(route, system, contents, signal, options);
    try {
      let text = response.first;
      for await (const part of response.stream) text += part;
      return text;
    } finally {
      response.close();
      await response.stream.return(undefined).catch(() => {});
    }
  }, signal);
}
