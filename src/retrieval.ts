import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";
import { DEFAULT_EMBEDDING, DIMENSIONS, embed, geminiKeys } from "./llm.js";

type Chunk = { id: number; title: string; source: string; verified: string; text: string };
type Hit = { id: number; distance?: number };
type PreviousTurn = { question: string; answer: string };

const directory = resolve(process.env.DATA_DIR || "data");
const model = process.env.GEMINI_EMBEDDING_MODEL || DEFAULT_EMBEDDING;
const memory = readFileSync("knowledge/ecell-memory.md", "utf8").replace(/\r\n/g, "\n");
const revision = createHash("sha256").update(memory).update(model).update("schema-1").digest("hex");
const chunks: Chunk[] = memory.split(/^## /m).slice(1).flatMap((section, index) => {
  const [title, sourceLine, dateLine, ...paragraphs] = section.trim().split("\n");
  const source = sourceLine?.match(/^Source: (https:\/\/\S+)$/)?.[1];
  const verified = dateLine?.match(/^Verified: (\d{4}-\d{2}-\d{2})$/)?.[1];
  const text = paragraphs.join("\n").trim();
  if (!source || !verified || !text || text.length > 2200) {
    throw new Error("Invalid memory section: " + title);
  }
  return [{ id: index + 1, title, source, verified, text }];
});
if (!chunks.length) throw new Error("No source sections were found.");

function openIndex() {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(resolve(directory, "knowledge.sqlite"), { allowExtension: true });
  sqliteVec.load(db);
  db.enableLoadExtension(false);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS metadata (name TEXT PRIMARY KEY, revision TEXT NOT NULL);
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
    if (revisionOf(db, "vectors") === revision) return chunks.length;
    const embeddings: Float32Array[] = [];
    for (let start = 0; start < chunks.length; start += 16) {
      embeddings.push(...await embed(keys, model, chunks.slice(start, start + 16), "RETRIEVAL_DOCUMENT"));
    }
    replaceIndex(db, "vectors", () => {
      const insert = db.prepare("INSERT INTO vectors(rowid, embedding) VALUES (?, ?)");
      for (const [index, chunk] of chunks.entries()) insert.run(BigInt(chunk.id), embeddings[index]);
    });
    return chunks.length;
  } finally {
    db.close();
  }
}

const stop = new Set(("a an the who how is are was to can do am i me my in on for of with it and what where " +
  "does have has should could which this that they them he she please tell get india startup now current " +
  "ka ki ke ko se me mein pe aur kya kaise kaun kitna hai hain karna karu chahiye mujhe mera meri batao").split(" "));
const aliases: [RegExp, string][] = [
  [/\b(ecell|e[ -]cell|nits|nit silchar)\b/i, "leadership silchar ecell"],
  [/\b(ai|artificial intelligence|web|technical)\s+heads?\b/i, "technical leadership"],
  [/\b(heads?|president|team|adhyaksh|pramukh|secretary|roster)\b/i, "leadership department heads associates"],
  [/\b(regist\w*|incorporat\w*|company|shuru|banau|banaun)\b/i, "registration incorporation spice"],
  [/\b(paisa|paise|fund\w*|yojana|schemes?|grants?|sarkari)\b/i, "schemes funding grant"],
  [/\b(manayata|maanayata|recogn\w*|certificate)\b/i, "recognition dpiit eligibility"],
  [/\b(band|khatam|open|deadline)\b/i, "deadline window"],
];

function lexicalQuery(text: string) {
  const expanded = text + " " + aliases.filter(([rule]) => rule.test(text)).map(([, words]) => words).join(" ");
  const terms = [...new Set(expanded.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]+/gu) ?? [])]
    .filter((term) => !stop.has(term)).slice(0, 38);
  return terms.map((word) => '"' + word + '"').join(" OR ");
}

export function createRetriever(keys: string[]) {
  const db = openIndex();
  if (revisionOf(db, "lexical") !== revision) {
    replaceIndex(db, "lexical", () => {
      const insert = db.prepare("INSERT INTO lexical(rowid, title, body) VALUES (?, ?, ?)");
      for (const chunk of chunks) insert.run(chunk.id, chunk.title, chunk.text);
    });
  }
  const lexical = db.prepare("SELECT rowid AS id FROM lexical WHERE lexical MATCH ? ORDER BY bm25(lexical, 4.5, 1.0) LIMIT 12");
  const semantic = db.prepare("SELECT rowid AS id, distance FROM vectors WHERE embedding MATCH ? AND k = 10 ORDER BY distance");
  const cache = new Map<string, { value: Float32Array; expires: number }>();
  const indexed = () => revisionOf(db, "vectors") === revision;
  return {
    indexed,
    count: chunks.length,
    close: () => db.close(),
    async search(question: string, previous: PreviousTurn | undefined, signal: AbortSignal) {
      const followUp = question.length < 34 ||
        /\b(it|that one|these|those|this one|next step|uske|iska|iske|uska|usi|ussi|us route|uss route|aur kya)\b/i.test(question);
      const context = previous && followUp
        ? question + "\nPrevious question: " + previous.question.slice(0, 250) +
          "\nPrevious answer: " + previous.answer.slice(0, 400)
        : question;
      const query = lexicalQuery(context);
      const prior = previous && followUp ? lexicalQuery(previous.answer.slice(0, 400)) : "";
      const keywords = query ? lexical.all(query) as unknown as Hit[] : [];
      const previousTopic = prior ? (lexical.all(prior) as unknown as Hit[]).slice(0, 3) : [];
      let meanings: Hit[] = [];
      if (indexed() && keys.length) {
        try {
          const saved = cache.get(context);
          let vector = saved && saved.expires > Date.now() ? saved.value : undefined;
          if (!vector) {
            const [value] = await embed(keys, model, [{ text: context }], "RETRIEVAL_QUERY",
              AbortSignal.any([signal, AbortSignal.timeout(11000)]));
            vector = value;
            if (cache.size >= 100) cache.delete(cache.keys().next().value!);
            cache.set(context, { value, expires: Date.now() + 5 * 60_000 });
          }
          const matches = semantic.all(vector) as unknown as Hit[];
          // Omit very weak results, especially on general questions.
          meanings = matches.filter(({ distance }) => (distance ?? 1) < 0.65);
        } catch {
          signal.throwIfAborted();
          // Still serve the curated index during embedding API incidents.
        }
      }
      const scores = new Map<number, number>();
      for (const [hits, weight] of [[keywords, 1.2], [meanings, 1], [previousTopic, 0.9]] as const) {
        hits.forEach(({ id }, index) => scores.set(id, (scores.get(id) ?? 0) + weight / (20 + index + 1)));
      }
      return [...scores].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([id]) => chunks[id - 1]);
    },
  };
}
