import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import { DEFAULT_EMBEDDING, DIMENSIONS, embed, geminiKeys } from "./llm.js";

type Chunk = { id: number; title: string; source: string; verified: string; text: string };
type Hit = { id: number; distance?: number };
type PreviousTurn = { question: string; answer: string };

const directory = resolve(process.env.DATA_DIR || "data");
const model = process.env.GEMINI_EMBEDDING_MODEL || DEFAULT_EMBEDDING;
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
const listing = /\b(competitions?|contests?|challenges?|spardha)\b/i;
const specificDetail = /\b(20\d{2}|\d+\.\d+|current|upcoming|next|latest|this year|is saal|iss saal|abhi|naya|registration|register|signup|join|apply|deadline|fees?|free|cost|eligib\w*|only|who can|team size|winners?|rules?|dates?|when|kab|format|venue|kahan|where)\b/i;

function matchesProgram(text: string, label: string) {
  const name = label.split(/[ (]/, 1)[0].toLowerCase();
  return nameTokens(text.replace(/empressario/gi, "Empresario")).includes(name);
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
  if (!named.length && /\bsrijan\b/i.test(question)) return;
  const context = `${previous?.question ?? ""} ${previous?.answer ?? ""}`;
  const lineups = named.length ? named : competitionLineups.filter(({ label }) => matchesProgram(context, label));
  const allPrograms = /\b(e[ -]?cell|nits|nit silchar)\b/i.test(question);
  const results = lineups.length ? lineups : allPrograms ? competitionLineups : [];
  if (!results.length) return;
  const rows = results.map(({ label, names }) => `- **${label}** — ${names.join(", ")}`);
  if (/\bsrijan\b/i.test(named.length ? question : `${question} ${context}`)) {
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
  `);
  return db;
}

function revisionOf(db: DatabaseSync, name: string) {
  return db.prepare("SELECT revision FROM metadata WHERE name = ?").get(name)?.revision;
}

function replaceIndex(db: DatabaseSync, name: "lexical" | "vectors", write: () => void) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("DELETE FROM " + name);
    write();
    db.prepare("INSERT OR REPLACE INTO metadata VALUES (?, ?)").run(name, revision);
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
const aliases: [RegExp, string][] = [
  [/\b(ecell|e[ -]cell|nits|nit silchar)\b/i, "silchar ecell"],
  [/\b(ai|artificial intelligence|web|technical)\s+heads?\b/i, "technical leadership"],
  [/\b(heads?|president|team|adhyaksh|pramukh|secretary|roster)\b/i, "leadership department heads associates"],
  [/\b(regist\w*|signup|sign\s+up|apply)\b/i, "registration deadline application"],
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

function lexicalQuery(text: string) {
  const expanded = text + " " + aliases.filter(([rule]) => rule.test(text)).map(([, words]) => words).join(" ");
  const terms = [...new Set(expanded.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]+/gu) ?? [])]
    .filter((term) => !stop.has(term)).slice(0, 38);
  return terms.map((word) => '"' + word + '"').join(" OR ");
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
  for (const [phrase, length] of namePhrases(question)) {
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
  const lexical = db.prepare("SELECT rowid AS id FROM lexical WHERE lexical MATCH ? ORDER BY bm25(lexical, 5.0, 1.0) LIMIT 24");
  const semantic = db.prepare("SELECT rowid AS id, distance FROM vectors WHERE embedding MATCH ? AND k = 40 ORDER BY distance");
  const countVectors = db.prepare("SELECT COUNT(*) AS value FROM vectors");
  const cache = new Map<string, { value: Float32Array; expires: number }>();
  const indexed = () => revisionOf(db, "vectors") === revision;
  return {
    indexed,
    count: chunks.length,
    vectorCount: () => indexed() ? Number(countVectors.get()?.value ?? 0) : 0,
    close: () => db.close(),
    async search(question: string, previous: PreviousTurn | undefined, signal: AbortSignal) {
      const titleMatches = exactTitleMatches(question);
      const followUp = !titleMatches.length && (question.length < 34 ||
        /\b(it|that one|these|those|this one|in them|among them|next step|uske|iske|uska|iska|usme|isme|unme|inme|unmein|inmein|unke|inke|usi|ussi|us route|uss route|aur kya)\b/i.test(question));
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
      let meanings: Hit[] = [];
      if (indexed() && keys.length) {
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
          const matches = semantic.all(vector) as unknown as Hit[];
          // Omit very weak results, especially on general questions.
          const parents = new Set<number>();
          for (const { id, distance } of matches) {
            const parent = passages[id - 1]?.id;
            if (parent === undefined || parents.has(parent) || (distance ?? 1) >= 0.65) continue;
            parents.add(parent);
            meanings.push({ id: parent });
          }
        } catch {
          signal.throwIfAborted();
          // Still serve the curated index during embedding API incidents.
        }
      }
      const scores = new Map<number, number>();
      for (const [hits, weight] of [[keywords, 1.2], [meanings, 1.05], [previousTopic, 0.9], [previousTitles, 1.1], [titleMatches, 1.35]] as const) {
        hits.forEach(({ id }, index) => scores.set(id, (scores.get(id) ?? 0) + weight / (20 + index + 1)));
      }
      const teamContext = previous && followUp ? `${question}\n${previous.question}` : question;
      const teamLookup = /\b(ecell|e[ -]cell|nits|nit silchar)\b/i.test(teamContext) &&
        /\b(heads?|president|core team|secretar\w*|leadership|roster)\b/i.test(teamContext);
      const historical = /\b(20\d{2}|former|previous|past|last year)\b/i.test(question);
      const ranked = [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id);
      const priority = teamLookup && !historical ? roster : lineups;
      const ordered = [...new Set([...priority.map(({ id }) => id), ...ranked])];
      return ordered.slice(0, 10).map((id) => chunks[id - 1]);
    },
  };
}
