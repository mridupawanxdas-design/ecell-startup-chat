import { setTimeout as delay } from "node:timers/promises";

export class GeminiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "GeminiError";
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

export async function withGeminiKeys<T>(
  keys: string[],
  action: (key: string) => Promise<T>,
  signal?: AbortSignal,
  pause = (ms: number) => delay(ms, undefined, { signal }),
): Promise<T> {
  if (keys.length === 0) throw new GeminiError(503, "Gemini credentials are missing.");
  let lastError = new GeminiError(503, "Gemini is unavailable.");
  for (let round = 0; round < 2; round++) {
    let transient = false;
    for (const key of keys) {
      signal?.throwIfAborted();
      try {
        return await action(key);
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error instanceof GeminiError
          ? error : new GeminiError(502, "Gemini connection failed.");
        if (lastError.status === 422) throw lastError;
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

async function post(model: string, method: string, key: string, body: object, signal: AbortSignal) {
  const response = await fetch(api + encodeURIComponent(model) + ":" + method, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new GeminiError(response.status, "Gemini rejected the request.");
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
  return withGeminiKeys(keys, async (key) => {
    const timeout = AbortSignal.timeout(7500);
    const response = await post(model, "batchEmbedContents", key, { requests },
      signal ? AbortSignal.any([timeout, signal]) : timeout);
    const data = await response.json() as { embeddings?: { values?: number[] }[] };
    const vectors = data.embeddings?.map((item) => item.values);
    if (!vectors || vectors.length !== texts.length || !vectors.every(
      (vector): vector is number[] => Array.isArray(vector) && vector.length === DIMENSIONS &&
        vector.every(Number.isFinite) && vector.some((value) => value !== 0),
    )) throw new GeminiError(502, "Gemini returned invalid embeddings.");
    return vectors.map((vector) => new Float32Array(vector));
  }, signal);
}

type StreamEvent = {
  error?: object;
  promptFeedback?: { blockReason?: string };
  candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
};

async function* readGemini(body: ReadableStream<Uint8Array>) {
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
        if (!payload || payload === "[DONE]") continue;
        const event = JSON.parse(payload) as StreamEvent;
        if (event.error) throw new GeminiError(502, "Gemini interrupted the response.");
        const candidate = event.candidates?.[0];
        const reason = candidate?.finishReason;
        if (event.promptFeedback?.blockReason || (reason && reason !== "STOP" && reason !== "MAX_TOKENS")) {
          throw new GeminiError(422, "I couldn’t answer that as written. Try rephrasing your question.");
        }
        if (reason === "STOP" || reason === "MAX_TOKENS") finished = true;
        const text = candidate?.content?.parts?.filter((part) => !part.thought).map((part) => part.text ?? "").join("");
        if (text) yield text;
      }
      if (done) break;
    }
    if (!finished) throw new GeminiError(502, "Gemini ended the response early.");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function generate(
  keys: string[], model: string, system: string, contents: GContent[], signal: AbortSignal,
) {
  return withGeminiKeys(keys, async (key) => {
    const controller = new AbortController();
    const attempt = AbortSignal.any([signal, controller.signal]);
    const deadline = setTimeout(() => controller.abort(), 9000);
    let stream: AsyncGenerator<string> | undefined;
    try {
      const response = await post(model, "streamGenerateContent?alt=sse", key, {
        contents,
        systemInstruction: { parts: [{ text: system }] },
        generationConfig: { maxOutputTokens: 1800, temperature: 0.45,
          ...(model.startsWith("gemini-3") ? { thinkingConfig: { thinkingLevel: "minimal" } } : {}) },
      }, attempt);
      if (!response.body) throw new GeminiError(502, "Gemini returned no response.");
      stream = readGemini(response.body);
      const first = await stream.next();
      if (first.done) throw new GeminiError(502, "Gemini returned an empty response.");
      clearTimeout(deadline);
      return { first: first.value, stream, close: () => controller.abort() };
    } catch (error) {
      clearTimeout(deadline);
      controller.abort();
      await stream?.return(undefined).catch(() => {});
      throw error;
    }
  }, signal);
}
