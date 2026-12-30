import assert from "node:assert/strict";
import { mkdtempSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseEmbedOrigins } from "../dist/embed-policy.js";
import { DIMENSIONS, ProviderError, generate, geminiKeys, generationRoutes, withFailover } from "../dist/llm.js";
import { isUnconfirmedReply, normalizeEventMentions, parseGroundedDraft, quickCourtesyReply, unconfirmedReply, verifiedReply, verifiedUnavailableReply } from "../dist/grounding.js";

test("handles casual replies with no references while factual questions still require evidence", () => {
  for (const message of [" hlo!! ", "hello", "heloooo"]) {
    assert.equal(quickCourtesyReply(message), "Hey! What’s on your mind?");
  }
  assert.equal(quickCourtesyReply("byeee"), "See you! Take care.");
  assert.equal(quickCourtesyReply("Hi, who is the president?"), undefined);
  const casual = parseGroundedDraft(JSON.stringify({
    status: "casual", language: "hinglish", answer: "Bilkul, main yahin hoon. Bolo!",
  }), []);
  assert.equal(verifiedReply(casual, "CASUAL", "sun rahe ho?"), "Bilkul, main yahin hoon. Bolo!");
  assert.match(verifiedReply(casual, "NO", "Hi, who is the president?"), /ecell@nits\.ac\.in/);
  assert.match(verifiedReply(casual, "YES", "Hi, who is the president?"), /ecell@nits\.ac\.in/);
  assert.deepEqual(parseGroundedDraft(JSON.stringify({
    status: "answer", language: "en", answer: "Registration is open.", evidence: [],
  }), []), { language: "en" });
  for (const answer of ["We’ll let you know when it opens.", "Jaise hi update aayega, hum bata denge!"]) {
    assert.deepEqual(parseGroundedDraft(JSON.stringify({ status: "casual", language: "hinglish", answer }), []), { language: "hinglish" });
  }
});

test("names the unverified detail and keeps an archived date out of future fallbacks", () => {
  const timeline = unconfirmedReply("Empressario 2027 ki dates kab update hongi?", "hinglish");
  assert.match(timeline, /Empresario 2027.*update kab aayega.*ecell@nits\.ac\.in/);
  assert.equal(unconfirmedReply("Empressario 2027 ki dates kab update hongi?", "hi"), timeline);
  assert.equal(isUnconfirmedReply(timeline), true);
  assert.doesNotMatch(timeline, /officially announce|bata denge/i);
  const signup = unconfirmedReply("Is registration open for Business Hackathon 2027?", "en");
  assert.match(signup, /registration details for Business Hackathon 2027.*ecell@nits\.ac\.in/);
  assert.doesNotMatch(signup, /dates|closed/i);
  const prior = { question: "Srijan 2027 kaisa event hai?", answer: "Srijan is the E-Cell entrepreneurship summit." };
  assert.match(unconfirmedReply("Where is it?", "en", prior), /venue for Srijan 2027/);
  assert.deepEqual(parseGroundedDraft('{"status":"unknown","language":"en","missing":"rules","answer":"Fake fact"}', []), { language: "en", missing: "rules" });
});

test("adapts unsuccessful requests without making up an event fact or contact", () => {
  assert.equal(normalizeEventMentions("when is srijian?"), "when is Srijan?");
  const participation = "mujhe upcoming srijian mei part lena hain";
  const fallback = unconfirmedReply(participation, "hi");
  assert.match(fallback, /Srijan.*signup details.*official form, eligibility aur deadline/);
  assert.equal(isUnconfirmedReply(fallback), true);
  const proposal = "I can’t verify the registration status for your company. If you received an acknowledgement, tell me which form it refers to.";
  const draft = parseGroundedDraft(JSON.stringify({ status: "unknown", language: "en", missing: "status", unavailableReply: proposal }), []);
  assert.equal(draft.unavailableReply, proposal);
  assert.equal(verifiedUnavailableReply(proposal, "UNKNOWN", "Is my incorporation approved?", "en"), proposal);
  assert.equal(verifiedUnavailableReply(proposal, "NO", "Is my incorporation approved?", "en"), undefined);
  assert.equal(parseGroundedDraft(JSON.stringify({ status: "unknown", unavailableReply: "Apply at https://example.org now." }), []).unavailableReply, undefined);
  assert.match(verifiedUnavailableReply("I can’t verify the next Srijan signup form.", "UNKNOWN", participation, "en"), /ecell@nits\.ac\.in/);
  const previous = { question: participation, answer: fallback };
  assert.match(unconfirmedReply("Do I have to pay for it?", "en", previous), /fee details for Srijan.*per person or per team/);
  const partial = { language: "en", answer: "Srijan is the entrepreneurship summit. I can’t verify the next edition’s form.", evidence: [], partial: true };
  assert.match(verifiedReply(partial, "PARTIAL", "I’d like to compete at the next Srijan. How do I join?"), /official signup form, eligibility and deadline/);
});

test("accepts a verbatim evidence quote and keeps numbered citations out of the reply", () => {
  const notes = [{
    title: "Bid-Wise 2026", verified: "2026-12-22",
    text: "Bid-Wise was listed for 17 January 2026 at New Gallery.",
  }];
  const draft = {
    status: "answer", language: "hinglish",
    answer: "Bid-Wise New Gallery mein listed tha [ 1 ].",
    evidence: [{ note: 1, quote: "17 January 2026 at New Gallery" }],
  };
  assert.equal(parseGroundedDraft(JSON.stringify(draft), notes).answer, "Bid-Wise New Gallery mein listed tha.");
  const withInvalidQuote = parseGroundedDraft(JSON.stringify({
    ...draft, evidence: [...draft.evidence, { note: 2, quote: "Unsupported made-up deadline" }],
  }), notes);
  assert.equal(withInvalidQuote.evidence.length, 1);
  assert.equal(withInvalidQuote.evidence[0].text, notes[0].text);
  const partial = parseGroundedDraft(JSON.stringify({
    ...draft, status: "partial", answer: "2026 mein New Gallery listed thi. Next edition confirm nahi hai.",
  }), notes);
  assert.ok("answer" in partial);
  assert.match(verifiedReply(partial, "PARTIAL", "Bid-Wise kab hai?"), /ecell@nits\.ac\.in/);
  const clarify = { ...partial, answer: "2026 mein New Gallery listed thi. Kaunsi edition ki baat kar rahe ho?" };
  assert.equal(verifiedReply(clarify, "CLARIFY", "Bid-Wise mein jaana hai"), clarify.answer);
  assert.doesNotMatch(verifiedReply(partial, "NO", "Bid-Wise kab hai?"), /New Gallery/);
  draft.evidence[0].quote = "18 January 2026 at New Gallery";
  assert.deepEqual(parseGroundedDraft(JSON.stringify(draft), notes), { language: "hinglish" });
  assert.match(unconfirmedReply("Next Bid-Wise kab hai?", ""), /ecell@nits\.ac\.in par pooch sakte ho/);
});

test("tries three credentials in order then waits 2.5 seconds for the next round", async () => {
  const calls = [];
  const keys = geminiKeys({ GEMINI_API_KEY_1: " k1 ", GEMINI_API_KEY_2: "k2", GEMINI_API_KEY_3: "k3" });
  const response = await withFailover(keys, async (key) => {
    calls.push(key);
    if (calls.length < 5) throw new ProviderError(429, "rate limit");
    return "ok";
  }, undefined, async (ms) => { calls.push(ms); });
  assert.deepEqual(calls, ["k1", "k2", "k3", 2500, "k1"]);
  assert.equal(response, "ok");
});

test("a client abort and permanent failures avoid a second retry round", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const pause = async () => assert.fail("unexpected wait");
  await assert.rejects(withFailover(["k1", "k2"], async () => {
    attempts++;
    controller.abort();
    throw new ProviderError(503, "unavailable");
  }, controller.signal, pause), { name: "AbortError" });
  assert.equal(attempts, 1);
  attempts = 0;
  await assert.rejects(withFailover(["k1", "k2"], async () => {
    attempts++;
    throw new ProviderError(401, "invalid");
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
  const answer = await generate(generationRoutes({ GEMINI_API_KEY_1: "k1", GEMINI_API_KEY_2: "k2" }), "system",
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

test("falls through both Gemini keys to Nemotron with the same RAG prompt", async (t) => {
  const calls = [];
  const routes = generationRoutes({ GEMINI_API_KEY_1: "g1", GEMINI_API_KEY_2: "g2", OPENROUTER_API_KEY: "or" });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.includes("googleapis")) {
      calls.push(options.headers["x-goog-api-key"]);
      return new Response(null, { status: 429 });
    }
    assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(options.headers.Authorization, "Bearer or");
    calls.push("nemotron");
    const request = JSON.parse(options.body);
    assert.match(request.model, /^nvidia\/nemotron-3\.5-lightning/);
    assert.deepEqual(request.messages, [
      { role: "system", content: "system" },
      { role: "assistant", content: "Past answer" },
      { role: "user", content: '{"references":[{"number":1}],"question":"Hi"}' },
    ]);
    return new Response(
      ': OPENROUTER PROCESSING\r\n\r\n' +
      'data: {"choices":[{"delta":{"reasoning":"Private thoughts"}}]}\r\n\r\n' +
      'data: {"choices":[{"delta":{"content":"Haan"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":", bilkul. [1]"},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n',
    );
  });
  const answer = await generate(routes, "system", [
    { role: "model", parts: [{ text: "Past answer" }] },
    { role: "user", parts: [{ text: '{"references":[{"number":1}],"question":"Hi"}' }] },
  ], new AbortController().signal);
  try {
    let text = answer.first;
    for await (const part of answer.stream) text += part;
    assert.equal(text, "Haan, bilkul. [1]");
    assert.deepEqual(calls, ["g1", "g2", "nemotron"]);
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
  const { buildIndex, createRetriever, localEmbedding, overlappingPassages, publishedCompetitionAnswer, publishedEventOverview, publishedRegistrationNextStep, publishedRosterAnswer, publishedTeamDeviceAnswer } = await import("../dist/retrieval.js");
  for (const question of ["events hosted in a year", "kya kya events hote hain", "What events does E-Cell organize?"]) {
    assert.match(publishedEventOverview(question), /EnGenius[\s\S]*Empresario[\s\S]*EIC[\s\S]*Eminence[\s\S]*Srijan/);
  }
  assert.equal(publishedEventOverview("What events will be hosted in 2027?"), undefined);
  assert.equal(publishedEventOverview("What events were held in 2024?"), undefined);
  assert.match(publishedRegistrationNextStep("then", {
    question: "What’s the all step to register a startup in India?",
    answer: "Start by choosing the company or LLP structure.",
  }), /next step.*documents.*SPICe\+.*FiLLiP/i);
  assert.equal(publishedRegistrationNextStep("then", { question: "Which Assam grant supports an incorporated startup?", answer: "Look at MASI." }), undefined);
  assert.match(publishedRegistrationNextStep("Company incorporate ho gayi aur CIN mil gaya. Ab kya karun?"), /banking.*GST.*DPIIT/);
  const dealRoom = { question: "The Deal Room EIC 2026 mein kaise register karte the?", answer: "Select your branch first." };
  assert.match(publishedTeamDeviceAnswer("Achha, usme team mein kitne log the aur phone use allowed tha kya?", dealRoom), /The Deal Room.*four.*phones allowed nahi/);
  assert.equal(publishedTeamDeviceAnswer("The Deal Room 2027 team size aur phone use?", dealRoom), undefined);
  assert.equal(localEmbedding("and the"), undefined);
  assert.ok(localEmbedding("business hackathon").some((value) => value !== 0));
  const events = {
    question: "mujhe yhi pe batao",
    answer: "EnGenius, Tecnoesis ka Empresario module, inter-branch EIC, Eminence, aur annual summit Srijan.",
  };
  const competitions = publishedCompetitionAnswer("unme jo jo competition hote hain wo", events);
  for (const name of [/Pitch Boxing/, /Business Hackathon/, /The Deal Room/, /E-Questa/, /Srijan/]) {
    assert.match(competitions, name);
  }
  const example = publishedCompetitionAnswer("kyu business hackathon etc?");
  assert.match(example, /Business Hackathon.*Empresario/);
  assert.match(example, /Bid-Wise/);
  assert.doesNotMatch(example, /EIC/);
  assert.equal(publishedCompetitionAnswer("Can I register for Business Hackathon now?", events), undefined);
  assert.equal(publishedCompetitionAnswer("Which competitions are in Srijan 2027?", events), undefined);
  assert.equal(publishedCompetitionAnswer("Why should a Business Hackathon use judges etc?", events), undefined);
  assert.equal(publishedCompetitionAnswer("What competitions happen next year?", events), undefined);
  assert.equal(publishedCompetitionAnswer("What competitions will there be?", events), undefined);
  assert.match(publishedCompetitionAnswer("what competitions are there?"), /Business Hackathon/);
  const longNote = "0123456789 ".repeat(120);
  const passages = overlappingPassages(longNote);
  assert.deepEqual(overlappingPassages("A short note."), ["A short note."]);
  assert.ok(passages.every((passage) => passage.length <= 550));
  assert.equal(passages[0].slice(-120), passages[1].slice(0, 120));
  assert.equal(passages[0] + passages.slice(1).map((passage) => passage.slice(120)).join(""), longNote);
  const rosterQuestion = "Who are the current heads of E-Cell NIT Silchar?";
  const roster = publishedRosterAnswer(rosterQuestion, "2026-12-22");
  assert.match(roster, /Shreya Agarwala/);
  assert.match(roster, /Dhruba Kumar Agarwalla/);
  assert.match(roster, /Himanshi Agarwal/);
  assert.doesNotMatch(roster, /Dev Mehrotra/);
  assert.equal(publishedRosterAnswer(rosterQuestion, "2027-09-01"), undefined);
  assert.equal(publishedRosterAnswer("Who headed E-Cell NIT Silchar in 2024?", "2026-12-22"), undefined);
  const localOnly = createRetriever([]);
  try {
    assert.equal(localOnly.indexed(), true);
    assert.equal(localOnly.neuralIndexed(), false);
    assert.ok(localOnly.vectorCount() > localOnly.count);
    const reg = await localOnly.search("then", {
      question: "What’s the all step to register a startup in India?",
      answer: "Start with the legal entity that fits your ownership and financing plans, such as a private limited company or LLP, then apply separately for recognition after you incorporate.",
    }, new AbortController().signal);
    assert.match(reg[0].title, /filing checklist and next steps/);
  } finally {
    localOnly.close();
  }
  const vectorCount = await buildIndex();
  const retriever = createRetriever(["test-key"]);
  try {
    assert.equal(retriever.indexed(), true);
    assert.equal(retriever.neuralIndexed(), true);
    assert.ok(vectorCount > retriever.count);
    assert.equal(retriever.vectorCount(), vectorCount);
    const signal = new AbortController().signal;
    const funding = await retriever.search("Assam startup MASI funding kaise milegi?", undefined, signal);
    assert.ok(funding.some(({ title }) => title.includes("MASI")));
    await retriever.search("Assam startup MASI funding kaise milegi?", undefined, signal);
    assert.equal(calls.filter((call) => call.startsWith("task:")).length, 1);
    const team = await retriever.search("Who is Dhruba Kumar Agarwalla, the AI Head?", undefined, signal);
    assert.match(team[0].text, /Dhruba Kumar Agarwalla/);
    const followUp = await retriever.search("Usi route pe focus karo. Mere paas 10,000 rupaye ka budget hai, aur do tea gardens mein pilot ke liye 14 din hain. Kal se kya karun?",
      { question: "Assam mein hardware prototype support kahan milega?", answer: "DST NIDHI PRAYAS 2.0 ka route check kar lo." }, signal);
    assert.ok(followUp.slice(0, 3).some(({ title }) => title.includes("PRAYAS")));
    await retriever.search("谁", undefined, signal);
    assert.ok(calls.includes("task: search result | query: 谁"));
    const event = await retriever.search("Bid-Wise ka registration deadline kya tha aur team mein kitne log?", undefined, signal);
    assert.ok(event.length <= 10);
    assert.equal(new Set(event.map(({ id }) => id)).size, event.length);
    assert.match(event[0].title, /Bid-Wise/);
    assert.match(event[0].text, /12 January 2026/);
    const hackathon = await retriever.search("business hackathon mei register karna hain", undefined, signal);
    assert.ok(hackathon.slice(0, 3).some(({ text }) => /registration deadline of 10 January 2026/.test(text)));
    const eventFollowUp = await retriever.search("Aur round ka format kya tha?", {
      question: "Empresario Business Hackathon 2026 ka registration deadline kya tha?",
      answer: "Deadline 10 January 2026 thi.",
    }, signal);
    assert.match(eventFollowUp[0].title, /Business Hackathon/);
    const dealRoomFollowUp = await retriever.search("Achha, usme team mein kitne log the aur phone use allowed tha kya?", {
      question: "EIC 2026 ke The Deal Room mein kaise register karte the?",
      answer: unconfirmedReply("kaise register karte the?", "hinglish"),
    }, signal);
    assert.match(dealRoomFollowUp[0].title, /The Deal Room/);
    const assamOptions = await retriever.search("What funding options could suit an early-stage startup in Assam?", undefined, signal);
    assert.ok(assamOptions.slice(0, 5).some(({ title, text }) => title.includes("Idea2POC") && text.includes("₹25 lakh")));
    const posterDate = await retriever.search("Srijan 3.0 mein Stock Market Simulation ke liye last entry kab thi?", undefined, signal);
    assert.ok(posterDate.slice(0, 6).some(({ text }) => /9 April 2022 at noon/.test(text) && /10–11 April/.test(text)));
    const quiz = await retriever.search("Business Beats EIC 2025 quiz mein apni branch se kitne log bhej sakte the?", undefined, signal);
    assert.ok(quiz.slice(0, 6).some(({ text }) => /one team of up to four/.test(text) && /department's society/.test(text)));
    const participation = await retriever.search("mujhe upcoming srijian mei part lena hain", undefined, signal);
    assert.match(participation[0].title, /Srijan National Innovation/);
    const teamFit = await retriever.search("I like inviting founders and planning speaker sessions. Which E-Cell team is closer to that work?", undefined, signal);
    assert.match(teamFit[0].title, /CurationXStartup/);
    const grouped = await retriever.search("unme jo jo competition hote hain wo", events, signal);
    for (const title of [/EnGenius 3.0/, /Empresario Tecnoesis 2026/, /EIC 2026 Entrepreneurship/, /Eminence 2025/]) {
      assert.ok(grouped.slice(0, 6).some((note) => title.test(note.title)));
    }
  } finally {
    retriever.close();
  }
});

test("iframe embedding is opt-in and restricted to exact trusted origins", () => {
  assert.deepEqual(parseEmbedOrigins(undefined), []);
  assert.deepEqual(parseEmbedOrigins("  "), []);
  assert.deepEqual(parseEmbedOrigins("https://ecellnits.org, https://www.ecellnits.org/,http://localhost:3000,https://ecellnits.org"), [
    "https://ecellnits.org", "https://www.ecellnits.org", "http://localhost:3000",
  ]);
  for (const invalid of [
    "*", "https://*.ecellnits.org", "https://ecellnits.org/path",
    "https://ecellnits.org?x=y", "https://ecellnits.org#fragment",
    "https://user@ecellnits.org", "http://ecellnits.org",
    "https://ecellnits.org; frame-ancestors *", "https://ecellnits.org,",
  ]) assert.throws(() => parseEmbedOrigins(invalid), /ECELL_EMBED_ORIGINS/);
});
