import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import { DEFAULT_EMBEDDING, DIMENSIONS, embed, geminiKeys } from "./llm.js";
import { normalizeEventMentions } from "./grounding.js";

type Chunk = { id: number; title: string; source: string; verified: string; text: string };
type Hit = { id: number; distance?: number };
type PreviousTurn = { question: string; answer: string };

const directory = resolve(process.env.DATA_DIR || "data");
const model = process.env.GEMINI_EMBEDDING_MODEL || DEFAULT_EMBEDDING;
const LOCAL_DIMENSIONS = 2048;
const memory = readdirSync("knowledge").filter((file) => file.endsWith(".md")).sort()
  .map((file) => readFileSync(resolve("knowledge", file), "utf8").replace(/\r\n/g, "\n"));
const revision = createHash("sha256").update(JSON.stringify(memory)).update(model).update("schema-3").digest("hex");
const chunks: Chunk[] = memory.flatMap((file) => file.split(/^## /m).slice(1)).map((section, index) => {
  const [title, sourceLine, dateLine, ...paragraphs] = section.trim().split("\n");
  const source = sourceLine?.match(/^Source: (https:\/\/\S+)$/)?.[1];
  const verified = dateLine?.match(/^Verified: (\d{4}-\d{2}-\d{2})$/)?.[1];
  const text = paragraphs.join("\n").trim();
  if (!source || !verified || !text || text.length > 2200) {
    throw new Error("Invalid memory section: " + title);
  }
  return { id: index + 1, title, source, verified, text };
});
if (!chunks.length) throw new Error("No source sections were found.");

const nameTokens = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
const competitionLineups = chunks.flatMap((chunk) => {
  const lineup = chunk.text.match(/^(.+) competitions: (.+)\.$/m);
  return lineup ? [{ id: chunk.id, label: lineup[1], names: lineup[2].split("; ") }] : [];
});
const eventOverview = chunks.find(({ title }) => title === "E-Cell initiatives and event families");
const initiativeNotes = chunks.filter(({ source }) => source === "https://www.ecellnits.org/initiatives");
const registrationGuide = chunks.find(({ title }) => title.startsWith("Startup registration in India — end-to-end"));
const departmentNotes = chunks.filter(({ title }) => title.startsWith("Recruitment brochure 2026 —"));
const departmentTopics: Array<[RegExp, RegExp]> = [
  [/\b(speakers?|webinars?|inviting founders|guest sessions?|curation\w*)\b/i, /CurationXStartup/],
  [/\b(sponsor\w*|brand partnerships?|marketing)\b/i, /sponsor and partner/],
  [/\b(design|visual|posters?|writing|scripts?|videography|filming|edit\w* videos?|reels?|publicity)\b/i, /design, video/],
  [/\b(logistics|operations|event management|outreach|collaborat\w*)\b/i, /Event Management/],
  [/\b(web development|coding|building websites|technical|software)\b/i, /Technical Team/],
];
const publishedTeamDeviceRules = chunks.flatMap(({ text }) => {
  const record = text.match(/^Team and phone rules for (.+) \((20\d\d|[^)]+ 20\d\d)\): one team of (\w+) per branch; phones prohibited during the activity\.$/m);
  return record ? [{ name: record[1], edition: record[2], size: record[3] }] : [];
});
const progression = /^(?:and\s+)?(?:then(?: what)?|next(?: steps?)?|what now|what's next|and after that|aur|fir|phir|uske baad(?: kya)?|iske baad(?: kya)?|ab kya)(?:\s*[?!.…]+)?$/i;
const incorporationTopic = /\b(?:incorporat\w*|spic[e]?\+?|fillip|llp|private limited|(?:register|registration).{0,28}(?:startup|company)|startup.{0,28}(?:register|registration))\b/i;
const broadEvents = /\b(events?|programmes?|initiatives?)\b/i;
const listing = /\b(competitions?|contests?|challenges?|spardha)\b/i;
const specificDetail = /\b(20\d{2}|\d+\.\d+|current|upcoming|next|latest|now|will|going to|this year|is saal|iss saal|abhi|naya|registration|register|signup|join|apply|deadline|fees?|free|cost|eligib\w*|only|who can|team size|winners?|rules?|dates?|when|kab|format|venue|kahan|where)\b/i;

function matchesProgram(text: string, label: string) {
  const name = label.split(/[ (]/, 1)[0].toLowerCase();
  return nameTokens(text.replace(/empressario/gi, "Empresario")).includes(name);
}

export function publishedEventOverview(question: string) {
  if (!eventOverview || !broadEvents.test(question) || specificDetail.test(question) || listing.test(question) ||
      /\b(past|held|happened|were there|last|history|count|how many|kitne)\b/i.test(question) ||
      /\b(engenius|empresario|tecnoesis|eic|eminence|srijan)\b/i.test(question)) return;
  const hinglish = /\b(kya|kaun|hote|hain|karwate|hota|batao|saal)\b/i.test(question);
  const eventRequest = /\b(what|which|types|list|hosted|hosts|organis\w*|organiz\w*|annual|in a year|every year|kya|kaun|batao)\b/i;
  if (!eventRequest.test(question) || !/^[\p{Script=Latin}\p{N}\p{P}\p{Z}\s]+$/u.test(question)) return;
  const facts = eventOverview.text.split("\n").filter((line) => line.startsWith("- **"));
  if (!facts.length) return;
  const heading = hinglish ? "E-Cell NIT Silchar mein saal bhar ye main events hote hain:" :
    "E-Cell NIT Silchar’s main event programmes across the year:";
  return heading + "\n\n" + facts.join("\n");
}

export function publishedRegistrationNextStep(question: string, previous?: PreviousTurn) {
  if (!registrationGuide) return;
  const finished = /\b(?:already incorporated|incorporate ho gayi|cin mil gaya|received (?:my|our|the) cin)\b/i;
  const requestAfterFormation = finished.test(question) && /\b(ab kya|what next|next steps?|what (?:should|do) i do)\b/i.test(question);
  const lastTopic = requestAfterFormation ? question : previous?.question.split("\n", 1)[0] ?? "";
  if (!requestAfterFormation && !progression.test(question.trim())) return;
  const india = /\b(india|mca|dpiit|nsws|fillip|spice|cin)\b/i;
  if ((!requestAfterFormation && !incorporationTopic.test(lastTopic)) || !india.test(`${lastTopic} ${previous?.answer ?? ""}`) ||
      /\b(funding|grants?|loan|subsidy|tax exemption|fees?|penalt\w*|events?|e[ -]?cell)\b/i.test(lastTopic)) return;
  const hinglish = /\b(aur|fir|phir|uske|iske|ab|kaise|mein|hain)\b/i.test(`${question} ${lastTopic}`);
  if (finished.test(lastTopic)) {
    return hinglish
      ? "Ab business banking aur books set up karo, phir apni activity aur state ke hisaab se GST ya licences check karo. Eligible ho toh Startup India ke liye DPIIT recognition alag se NSWS par apply kar sakte ho."
      : "Next, set up banking and bookkeeping, and check the GST or licence requirements for your business and state. If eligible, you can separately apply for DPIIT recognition through NSWS.";
  }
  return hinglish
    ? "Entity decide ho gayi hai toh next step proposed name, founders ke ID/address proofs aur registered office ke documents ready karna hai. Company ke liye MCA par SPICe+, LLP ke liye FiLLiP file karo. Agar already incorporate ho chuke ho, toh applicable approvals aur optional DPIIT recognition check karo."
    : "If you’ve chosen the entity, the next step is to prepare the proposed name, the founders’ ID and address proofs, and registered-office documents. Then file **SPICe+** for a company or **FiLLiP** for an LLP on MCA. If you’ve already incorporated, move on to applicable approvals and optional DPIIT recognition.";
}

export function publishedTeamDeviceAnswer(question: string, previous?: PreviousTurn) {
  if (!/\b(team size|team mein kitne|team me kitne|how many (?:people|members|participants))\b/i.test(question) ||
      !/\b(phones?|mobiles?)\b/i.test(question) || /\b(upcoming|next|open|current|registration|register|fees?|deadline|venue|when|kab)\b/i.test(question)) return;
  const explicitTitle = exactTitleMatches(question).length > 0;
  const context = explicitTitle ? question : `${question} ${previous?.question ?? ""} ${previous?.answer ?? ""}`;
  const years = nameTokens(context).filter((token) => /^20\d\d$/.test(token));
  const subject = ` ${nameTokens(context).join(" ")} `;
  const matches = publishedTeamDeviceRules.filter(({ name, edition }) =>
    subject.includes(` ${nameTokens(name).join(" ")} `) && (!years.length || years.every((year) => edition.includes(year))));
  if (matches.length !== 1) return;
  const { name, edition, size } = matches[0];
  if (/\b(usme|isme|mein|kitne|tha|kya)\b/i.test(question)) {
    return `**${name} (${edition})** mein har branch se ${size} members ki ek team allowed thi. Activity ke dauran phones allowed nahi the.`;
  }
  return `For **${name} (${edition})**, each branch could send one team of ${size}. Mobile phones weren’t allowed during the activity.`;
}

export function publishedCompetitionAnswer(question: string, previous?: PreviousTurn) {
  // Leave detailed, current, and edition-specific requests to the evidence pipeline.
  if (specificDetail.test(question) || /[^\p{Script=Latin}\p{P}\p{N}\p{Z}\s]/u.test(question)) return;
  const hinglish = /\b(unme|inme|jo|hote|hota|hain|batao|kaun|kyu|kyun|bhi|aur|jaise|isme|usme)\b/i.test(question);
  const named = competitionLineups.filter(({ label }) => matchesProgram(question, label));
  if (!listing.test(question) && /\b(etc|jaise|bhi)\b/i.test(question) && question.length < 90) {
    const examples = competitionLineups.flatMap(({ label, names }) => names.filter((name) =>
      name.length >= 5 && (` ${nameTokens(question).join(" ")} `).includes(` ${nameTokens(name).join(" ")} `))
      .map((name) => ({ label, name, others: names.filter((item) => item !== name) })));
    if (examples.length === 1) {
      const { label, name, others } = examples[0];
      const exampleOnly = nameTokens(question).filter((word) => !nameTokens(name).includes(word) &&
        !/^(?:kyu|kyun|haan|aur|etc|jaise|bhi|what|how|about|and|others|the)$/.test(word));
      if (exampleOnly.length) return;
      return hinglish
        ? `Haan, **${name}** ${label} mein listed tha. Usi edition mein ${others.join(", ")} bhi listed the.`
        : `**${name}** was listed under ${label}, alongside ${others.join(", ")}.`;
    }
  }
  if (!listing.test(question) || /\b(win|best|recommend|suggest|prepare|preparation|tips|kaise|kyu|kyun)\b/i.test(question)) return;
  if (!/\b(what|which|names?|list|kaun|kya|jo jo|hote|hota|naam|batao)\b/i.test(question) && question.length > 25) return;
  const context = `${previous?.question ?? ""} ${previous?.answer ?? ""}`;
  const lineups = named.length ? named : competitionLineups.filter(({ label }) => matchesProgram(context, label));
  const allPrograms = /\b(e[ -]?cell|nits|nit silchar)\b/i.test(question) ||
    /^(?:what|which|list|kya kya|kaun se|kaun kaun se)\s+(?:the\s+)?(?:competitions?|contests?)(?:\s+(?:are there|were there|hote hain|hai))?[?.!\s]*$/i.test(question.trim());
  const results = lineups.length ? lineups : allPrograms ? competitionLineups : [];
  if (!results.length) return;
  const rows = results.map(({ label, names }) => `- **${label}** — ${names.join(", ")}`);
  if (!results.some(({ label }) => matchesProgram("Srijan", label)) &&
      /\bsrijan\b/i.test(named.length ? question : `${question} ${context}`)) {
    rows.push(hinglish ? "- **Srijan** — iske liye verified competition list mere paas nahi hai." :
      "- **Srijan** — I don’t have a verified competition lineup.");
  }
  return (hinglish ? "Haan, past editions mein ye competitions listed the:" : "Here’s what the published lineups listed for past editions:") + "\n\n" + rows.join("\n");
}

export function overlappingPassages(text: string) {
  const maxLength = 550;
  const overlap = 120;
  const passages: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + maxLength, text.length);
    if (end < text.length) {
      // Stay close to the requested size while avoiding a split inside a word.
      const boundary = text.slice(end - 60, end).search(/\s\S*$/u);
      if (boundary >= 0) end += boundary - 59;
    }
    passages.push(text.slice(start, end));
    if (end === text.length) break;
    start = end - overlap;
  }
  return passages;
}

const passages = chunks.flatMap(({ id, title, text }) =>
  overlappingPassages(text).map((passage) => ({ id, title, text: passage })));

// Only these published tables define the current student leadership roster.
const roster = chunks.filter(({ source, title }) => source === "https://www.ecellnits.org/team" &&
  /^E-Cell NIT Silchar 2026–2027 (?:leadership and technical heads|department heads)$/.test(title));
const rosterRows = roster.flatMap(({ text }) => [...text.matchAll(/^\| ([^|]+?) \| ([^|]+?) \|$/gm)]
  .filter(([, role]) => role !== "---" && !/^(?:Role|Department or role)$/.test(role))
  .map(([, role, names]) => ({ role, names })));
const groupQuestion = /^(?:(?:who (?:are|is) (?:the )?|list (?:the )?|show me (?:the )?)(?:current )?(?:(?:core )?team|(?:department )?heads|leadership) (?:of|at) (?:e[ -]?cell (?:nit silchar|nits)|nit silchar e[ -]?cell)|(?:e[ -]?cell (?:nit silchar|nits)|nit silchar e[ -]?cell) (?:ke )?(?:current )?(?:heads|core team) (?:kaun (?:hai|hain)|kaun kaun hain))$/i;

export function publishedRosterAnswer(question: string, today: string) {
  if (today < "2026-07-01" || today >= "2027-07-01" || roster.length !== 2 || rosterRows.length < 15) return;
  const clean = question.trim().replace(/[?.!]+$/, "").replace(/\s+/g, " ");
  if (!groupQuestion.test(clean)) return;
  const heading = /\bkaun\b/i.test(clean)
    ? "E-Cell NIT Silchar ki **2026–27 core team** ke heads:"
    : "Here are the **2026–27 E-Cell NIT Silchar leads**:";
  return heading + "\n\n" + rosterRows.map(({ role, names }) => "- **" + role + "** — " + names).join("\n");
}

function openIndex() {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(resolve(directory, "knowledge.sqlite"), { allowExtension: true });
  sqliteVec.load(db);
  db.enableLoadExtension(false);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, revision TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS source_notes (id INTEGER PRIMARY KEY, title TEXT, url TEXT, verified TEXT);
    CREATE VIRTUAL TABLE IF NOT EXISTS lexical USING fts5(title, body, tokenize='unicode61 remove_diacritics 2');
    CREATE VIRTUAL TABLE IF NOT EXISTS vectors USING vec0(embedding float[${DIMENSIONS}] distance_metric=cosine);
    CREATE VIRTUAL TABLE IF NOT EXISTS local_vectors USING vec0(embedding float[${LOCAL_DIMENSIONS}] distance_metric=cosine);
  `);
  return db;
}

function revisionOf(db: DatabaseSync, name: string) {
  return db.prepare("SELECT revision FROM metadata WHERE name = ?").get(name)?.revision;
}

function replaceIndex(db: DatabaseSync, name: "lexical" | "vectors" | "local_vectors", write: () => void, indexRevision = revision) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM " + name);
    write();
    db.prepare("INSERT OR REPLACE INTO metadata VALUES (?, ?)").run(name, indexRevision);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export async function buildIndex() {
  const keys = geminiKeys();
  if (!keys.length) throw new Error("Set GEMINI_API_KEY_1 before indexing the knowledge base.");
  const db = openIndex();
  try {
    if (revisionOf(db, "vectors") === revision) return passages.length;
    const embeddings: Float32Array[] = [];
    for (let start = 0; start < passages.length; start += 16) {
      embeddings.push(...await embed(keys, model, passages.slice(start, start + 16), "RETRIEVAL_DOCUMENT"));
    }
    replaceIndex(db, "vectors", () => {
      const insert = db.prepare("INSERT INTO vectors(rowid, embedding) VALUES (?, ?)");
      for (const [index, vector] of embeddings.entries()) insert.run(BigInt(index + 1), vector);
    });
    return passages.length;
  } finally {
    db.close();
  }
}

const stop = new Set(("a an the who how is are was to can do am i me my in on for of with it and what where " +
  "does have has should could which this that they them he she please tell get india startup now current " +
  "ka ki ke ko se me mein pe aur kya kaise kaun kitna hai hain karna karu chahiye mujhe mera meri batao").split(" "));
const participationIntent = /\b(?:take part|part lena|hissa lena|participat\w*|join|take a place|enter the next|compete|sign me up)\b/i;
const aliases: [RegExp, string][] = [
  [/\b(ecell|e[ -]cell|nits|nit silchar)\b/i, "silchar ecell"],
  [/\b(ai|artificial intelligence|web|technical)\s+heads?\b/i, "technical leadership"],
  [/\b(heads?|president|team|adhyaksh|pramukh|secretary|roster)\b/i, "leadership department heads associates"],
  [/\b(regist\w*|signup|sign\s+up|apply)\b/i, "registration deadline application"],
  [participationIntent, "participation registration eligibility signup"],
  [/\b(incorporat\w*|company|shuru|banau|banaun)\b/i, "registration incorporation spice"],
  [/\b(paisa|paise|fund\w*|yojana|schemes?|grants?|sarkari)\b/i, "schemes funding grant"],
  [/\b(manayata|maanayata|recogn\w*|certificate)\b/i, "recognition dpiit eligibility"],
  [/\b(band|khatam|open|deadline)\b/i, "deadline window"],
  [/\b(kab|schedule|dates?|timing|kahan|where)\b/i, "schedule venue date"],
  [/\b(equesta|e-questa)\b/i, "questa"],
  [/\b(ehack|e-hack)\b/i, "ehack hack eminence"],
  [/\b(ad[o]?\s*shuffle)\b/i, "adoshuffle"],
  [/\b(engenius|ingenius)\b/i, "engenius"],
  [/\b(empresario|empressario)\b/i, "empresario tecnoesis"],
];

function expandedTerms(text: string) {
  const canonical = normalizeEventMentions(text);
  return canonical + " " + aliases.filter(([rule]) => rule.test(canonical)).map(([, words]) => words).join(" ");
}

function lexicalQuery(text: string) {
  const expanded = expandedTerms(text);
  const terms = [...new Set(expanded.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]+/gu) ?? [])]
    .filter((term) => !stop.has(term)).slice(0, 38);
  return terms.map((word) => '"' + word + '"').join(" OR ");
}

// Compact local vectors keep similarity search available without an API call.
// Word features carry most of the score; character features handle spelling variation.
export function localEmbedding(text: string): Float32Array | undefined {
  const words = new Set(nameTokens(expandedTerms(text.normalize("NFKC")))
    .filter((word) => word.length >= 2 && !stop.has(word)));
  if (!words.size) return;
  const vector = new Float32Array(LOCAL_DIMENSIONS);
  const features = new Map<string, number>();
  for (const word of words) {
    features.set(`word:${word}`, 2);
    const letters = Array.from(`^${word}$`);
    for (let offset = 0; offset + 3 <= letters.length; offset++) {
      features.set(`tri:${letters.slice(offset, offset + 3).join("")}`, 0.4);
    }
  }
  for (const [feature, weight] of features) {
    let hash = 2166136261;
    for (let offset = 0; offset < feature.length; offset++) hash = Math.imul(hash ^ feature.charCodeAt(offset), 16777619);
    vector[(hash >>> 0) % LOCAL_DIMENSIONS] += hash >>> 31 ? -weight : weight;
  }
  return vector;
}

const genericNameWords = new Set("ecell e cell nit nits silchar event events programme startup 2026 2025 2027".split(" "));

function namePhrases(text: string) {
  const words = nameTokens(text);
  const phrases = new Map<string, number>();
  for (let index = 0; index < words.length; index++) {
    for (let size = 2; size <= 4 && index + size <= words.length; size++) {
      const phrase = words.slice(index, index + size);
      if (phrase.filter((word) => !genericNameWords.has(word) && !stop.has(word)).length >= 2) {
        phrases.set(phrase.join(" "), size);
      }
    }
  }
  return phrases;
}

const titleIndex = new Map<string, number[]>();
for (const { id, title } of chunks) {
  for (const phrase of namePhrases(title).keys()) {
    const matches = titleIndex.get(phrase);
    if (matches) matches.push(id);
    else titleIndex.set(phrase, [id]);
  }
}

function exactTitleMatches(question: string) {
  const scores = new Map<number, number>();
  const lookup = normalizeEventMentions(question);
  for (const [phrase, length] of namePhrases(lookup)) {
    for (const id of titleIndex.get(phrase) ?? []) {
      scores.set(id, Math.max(scores.get(id) ?? 0, length));
    }
  }
  return [...scores].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([id]) => ({ id }));
}

export function createRetriever(keys: string[]) {
  const db = openIndex();
  if (revisionOf(db, "lexical") !== revision) {
    replaceIndex(db, "lexical", () => {
      const insert = db.prepare("INSERT INTO lexical(rowid, title, body) VALUES (?, ?, ?)");
      db.exec("DELETE FROM source_notes");
      const source = db.prepare("INSERT INTO source_notes(id, title, url, verified) VALUES (?, ?, ?, ?)");
      for (const chunk of chunks) {
        insert.run(chunk.id, chunk.title, chunk.text);
        source.run(chunk.id, chunk.title, chunk.source, chunk.verified);
      }
    });
  }
  const localRevision = `${revision}:word-character-1`;
  if (revisionOf(db, "local_vectors") !== localRevision) {
    replaceIndex(db, "local_vectors", () => {
      const insert = db.prepare("INSERT INTO local_vectors(rowid, embedding) VALUES (?, ?)");
      passages.forEach(({ title, text }, index) => {
        const vector = localEmbedding(`${title}\n${text}`);
        if (vector) insert.run(BigInt(index + 1), vector);
      });
    }, localRevision);
  }
  const lexical = db.prepare("SELECT rowid AS id FROM lexical WHERE lexical MATCH ? ORDER BY bm25(lexical, 5.0, 1.0) LIMIT 24");
  const semantic = db.prepare("SELECT rowid AS id, distance FROM vectors WHERE embedding MATCH ? AND k = 40 ORDER BY distance");
  const local = db.prepare("SELECT rowid AS id, distance FROM local_vectors WHERE embedding MATCH ? AND k = 40 ORDER BY distance");
  const vectorCount = db.prepare("SELECT COUNT(*) AS value FROM local_vectors");
  const cache = new Map<string, { value: Float32Array; expires: number }>();
  const neuralIndexed = () => revisionOf(db, "vectors") === revision;
  const localCount = Number(vectorCount.get()?.value ?? 0);
  function distinctParents(matches: Hit[], maximumDistance: number) {
    const parents = new Set<number>();
    for (const { id, distance } of matches) {
      const parent = passages[id - 1]?.id;
      if (parent !== undefined && distance !== undefined && distance < maximumDistance) parents.add(parent);
    }
    return Array.from(parents, (id) => ({ id }));
  }
  return {
    indexed: () => localCount > 0,
    neuralIndexed,
    count: chunks.length,
    vectorCount: () => localCount,
    close: () => db.close(),
    async search(question: string, previous: PreviousTurn | undefined, signal: AbortSignal) {
      question = normalizeEventMentions(question);
      const titleMatches = exactTitleMatches(question);
      const followUp = !titleMatches.length && (progression.test(question.trim()) ||
        /\b(it|that one|these|those|this one|in them|among them|next step|uske|iske|uska|iska|usme|isme|unme|inme|unmein|inmein|unke|inke|usi|ussi|us route|uss route|aur kya)\b/i.test(question) ||
        (question.length < 34 && !broadEvents.test(question)));
      const context = previous && followUp
        ? question + "\nPrevious question: " + previous.question.slice(0, 250) +
          "\nPrevious answer: " + previous.answer.slice(0, 400)
        : question;
      const query = lexicalQuery(context);
      const prior = previous && followUp ? lexicalQuery(previous.answer.slice(0, 400)) : "";
      const keywords = query ? lexical.all(query) as unknown as Hit[] : [];
      const previousTopic = prior ? (lexical.all(prior) as unknown as Hit[]).slice(0, 3) : [];
      const previousTitles = previous && followUp ? exactTitleMatches(previous.question) : [];
      const lineups = listing.test(question)
        ? competitionLineups.filter(({ label }) => matchesProgram(context, label)) : [];
      const processGuide = registrationGuide && incorporationTopic.test(context) &&
        (progression.test(question.trim()) || /\b(?:all|full|checklist|steps?|process|kaise)\b/i.test(question))
        ? [registrationGuide] : [];
      const roleQuestion = /\b(team|department|role|wing|committee|kaunsi team|konsi team)\b/i.test(question) &&
        /\b(which|what does|where|best|closer|suit\w*|work|do(?:es)?|does what|fit|karti|karta|kaun|kaunsi|konsi)\b/i.test(question);
      const roleNotes = roleQuestion ? departmentNotes.filter(({ title }) =>
        departmentTopics.some(([query, topic]) => query.test(question) && topic.test(title))) : [];
      const initiativeContext = participationIntent.test(question) && !/\b(?:past|how did|was held|karte the|last year)\b/i.test(question)
        ? initiativeNotes.filter(({ title }) => matchesProgram(context, title)) : [];
      const localQuery = localEmbedding(context);
      const similar = localQuery ? distinctParents(local.all(localQuery) as unknown as Hit[], 0.86) : [];
      let meanings: Hit[] = [];
      if (neuralIndexed() && keys.length) {
        try {
          const saved = cache.get(context);
          let vector = saved && saved.expires > Date.now() ? saved.value : undefined;
          if (vector && saved) {
            cache.delete(context);
            cache.set(context, saved);
          } else {
            const [value] = await embed(keys, model, [{ text: context }], "RETRIEVAL_QUERY",
              AbortSignal.any([signal, AbortSignal.timeout(titleMatches.length ? 4500 : 8500)]));
            vector = value;
            if (cache.size >= 100) cache.delete(cache.keys().next().value!);
            cache.set(context, { value, expires: Date.now() + 5 * 60_000 });
          }
          meanings = distinctParents(semantic.all(vector) as unknown as Hit[], 0.65);
        } catch {
          signal.throwIfAborted();
          // Still serve the curated index during embedding API incidents.
        }
      }
      const scores = new Map<number, number>();
      for (const [hits, weight] of [[keywords, 1.2], [meanings, 1.05], [similar, 0.5], [previousTopic, 0.9], [previousTitles, 1.1], [titleMatches, 1.35]] as const) {
        hits.forEach(({ id }, index) => scores.set(id, (scores.get(id) ?? 0) + weight / (20 + index + 1)));
      }
      const teamContext = previous && followUp ? `${question}\n${previous.question}` : question;
      const teamLookup = /\b(ecell|e[ -]cell|nits|nit silchar)\b/i.test(teamContext) &&
        /\b(heads?|president|core team|secretar\w*|leadership|roster)\b/i.test(teamContext);
      const historical = /\b(20\d{2}|former|previous|past|last year)\b/i.test(question);
      const ranked = [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id);
      const priority = teamLookup && !historical ? roster : [...roleNotes, ...initiativeContext, ...lineups, ...processGuide];
      const ordered = [...new Set([...priority.map(({ id }) => id), ...ranked])];
      return ordered.slice(0, 10).map((id) => chunks[id - 1]);
    },
  };
}
