import assert from "node:assert/strict";
import { mkdtempSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DIMENSIONS, GeminiError, generate, geminiKeys, withGeminiKeys } from "../dist/gemini.js";

test("tries three credentials in order then waits 2.5 seconds for the next round", async () => {
  const calls = [];
  const keys = geminiKeys({ GEMINI_API_KEY_1: " k1 ", GEMINI_API_KEY_2: "k2", GEMINI_API_KEY_3: "k3" });
  const response = await withGeminiKeys(keys, async (key) => {
    calls.push(key);
    if (calls.length < 5) throw new GeminiError(429, "rate limit");
    return "ok";
  }, undefined, async (ms) => { calls.push(ms); });
  assert.deepEqual(calls, ["k1", "k2", "k3", 2500, "k1"]);
  assert.equal(response, "ok");
});

test("a client abort and permanent failures avoid a second retry round", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const pause = async () => assert.fail("unexpected wait");
  await assert.rejects(withGeminiKeys(["k1", "k2"], async () => {
    attempts++;
    controller.abort();
    throw new GeminiError(503, "unavailable");
  }, controller.signal, pause), { name: "AbortError" });
  assert.equal(attempts, 1);
  attempts = 0;
  await assert.rejects(withGeminiKeys(["k1", "k2"], async () => {
    attempts++;
    throw new GeminiError(401, "invalid");
  }, undefined, pause), { status: 401 });
  assert.equal(attempts, 2);
});

test("stream switches keys before first text and decodes split UTF-8", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const key = options.headers["x-goog-api-key"];
    calls.push(key);
    if (key === "k1") return new Response(null, { status: 503 });
    const payload =
      'data: {"candidates":[{"content":{"parts":[{"text":"private thought","thought":true}]}}]}\r\n\r\n' +
      'data: {"candidates":[{"content":{"parts":[{"text":"Haan, ₹20 lakh."}]}}]}\n\n' +
      'data: {"candidates":[{"finishReason":"STOP"}]}\n\n';
    const bytes = new TextEncoder().encode(payload);
    return new Response(new ReadableStream({ start(stream) {
      for (const byte of bytes) stream.enqueue(Uint8Array.of(byte));
      stream.close();
    } }));
  });
  const answer = await generate(["k1", "k2"], "gemini-3.5-flash-lite", "system",
    [{ role: "user", parts: [{ text: "Question" }] }], new AbortController().signal);
  try {
    let text = answer.first;
    for await (const part of answer.stream) text += part;
    assert.equal(text, "Haan, ₹20 lakh.");
    assert.deepEqual(calls, ["k1", "k2"]);
  } finally {
    answer.close();
  }
});

test("stores vectors in SQLite and retrieves both Hinglish and named campus topics", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ecell-index-"));
  const oldDirectory = process.env.DATA_DIR;
  const oldKey = process.env.GEMINI_API_KEY_1;
  process.env.DATA_DIR = directory;
  process.env.GEMINI_API_KEY_1 = "test-key";
  t.after(() => {
    if (oldDirectory === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = oldDirectory;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY_1;
    else process.env.GEMINI_API_KEY_1 = oldKey;
    try { unlinkSync(join(directory, "knowledge.sqlite")); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    rmdirSync(directory);
  });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.match(url, /:batchEmbedContents$/);
    const { requests } = JSON.parse(options.body);
    const embeddings = requests.map(({ content, outputDimensionality, taskType }) => {
      assert.equal(taskType, undefined);
      assert.equal(outputDimensionality, DIMENSIONS);
      const text = content.parts[0].text;
      assert.match(text, /^(title: |task: search result \| query: )/);
      calls.push(text);
      const values = Array(DIMENSIONS).fill(0);
      const topic = /masi|assam startup/i.test(text) ? 0 : /dhruba|technical heads/i.test(text) ? 1 : 2;
      values[topic] = 1;
      return { values };
    });
    return Response.json({ embeddings });
  });
  const { buildIndex, createRetriever } = await import("../dist/retrieval.js");
  assert.ok(await buildIndex() >= 20);
  const retriever = createRetriever(["test-key"]);
  try {
    assert.equal(retriever.indexed(), true);
    const signal = new AbortController().signal;
    const funding = await retriever.search("Assam startup MASI funding kaise milegi?", undefined, signal);
    assert.ok(funding.some(({ title }) => title.includes("MASI")));
    await retriever.search("Assam startup MASI funding kaise milegi?", undefined, signal);
    assert.equal(calls.filter((call) => call.startsWith("task:")).length, 1);
    const team = await retriever.search("Who is Dhruba Kumar Agarwalla, the AI Head?", undefined, signal);
    assert.match(team[0].text, /Dhruba Kumar Agarwalla/);
  } finally {
    retriever.close();
  }
});
