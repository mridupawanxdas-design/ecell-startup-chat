# E-Cell Startup Chat

A multilingual chat app for founders and students at NIT Silchar. It follows the language and script of each question, handles follow-ups, and cites dated primary sources for Indian registration, funding, and E-Cell facts. General questions can use the model without citations. The app is an independent project.

## Run locally

Use Node.js 22.18+ on a platform supported by [sqlite-vec](https://github.com/asg017/sqlite-vec).

```sh
npm ci
npm run build
```

Copy `.env.example` to `.env`. Set `GEMINI_API_KEY_1` and optionally `GEMINI_API_KEY_2` for Gemini generation and embeddings. Set `OPENROUTER_API_KEY` to enable Nemotron as the last generation route. The old `GEMINI_API_KEY` variable still works as the first key, and `GEMINI_API_KEY_3` is supported for deployments with a third Gemini key. Keep keys in environment secrets on a host.

```sh
npm run index
npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). By default, local indexing is a separate command. The chat uses keyword retrieval when the vector index is missing, outdated, or an embedding request fails. `GET /api/health` exposes configuration readiness, preview and vector-index status, and the number of memory sections. Gemini credentials are required to generate replies. To try the app without keys, set `ECELL_PREVIEW=1`. Preview mode returns matching excerpts and their source links.

## How it works

- [E-Cell and startup knowledge base](knowledge/ecell-memory.md) is the editable source of truth. Each level-two section is one retrieval document with its source and verification date. After editing the file or changing the embedding model, run `npm run index` and restart the app.
- SQLite FTS5 retrieves exact terms and common Hinglish equivalents. Gemini Embedding 2 and sqlite-vec retrieve semantic matches from a persistent 768-dimensional cosine index. Reciprocal rank fusion combines results. At most six sections are sent as evidence. The last ten completed messages supply conversational context. Search uses the current question and, for short follow-ups, the previous question. The semantic lookup is backed by a bounded short-lived in-memory query cache. [Hybrid search reference](https://qdrant.tech/documentation/search/hybrid-queries/) · [Gemini embedding formats](https://aistudio.google.com/docs/embeddings)
- Gemini 3.5 Flash-Lite is the default fast model. Gemini 3.6 Flash is an optional upgrade via `GEMINI_MODEL`. The system instruction in [src/system-prompt.md](src/system-prompt.md) is capped at 7,000 UTF-8 bytes at startup. Evidence and history are supplied separately from that instruction. [Gemini model docs](https://aistudio.google.com/docs/models)
- Generation tries the configured Gemini keys in order, then NVIDIA Nemotron 3.5 Lightning through OpenRouter. Nemotron defaults to the free endpoint. Set `OPENROUTER_MODEL` to choose another route. If the pool is exhausted and any error is transient, the app waits **2.5 seconds** and tries one more round, within the request deadline. Generation can switch providers until it has the first answer fragment. If a visible stream breaks, the UI offers a retry on the original question. Google shares API quotas across keys in the same project. [Gemini rate limits](https://aistudio.google.com/docs/rate-limits) · [OpenRouter model](https://openrouter.ai/nvidia/nemotron-3.5-lightning:free)
- The same-origin server streams newline-delimited JSON and provides source links from the knowledge base only. The app limits request size, per-IP traffic, concurrent chats, input length and provider response time. Messages are stored in the active tab's session storage. The app sends the question, recent turns and retrieved evidence to Gemini or the OpenRouter fallback and keeps no chat database.

## Deploy

Build and run the Docker image with Gemini credentials injected from your host. The image uses `ECELL_AUTO_INDEX=1` to rebuild a missing or outdated vector index in the background when keys are configured. Mount a persistent volume at `/app/data` to keep the index across restarts where supported. The [Render preview](https://ecell-startup-chat.onrender.com) uses the free service tier, which can sleep when idle. Configure your hosting proxy to stream response chunks. Set `TRUST_PROXY_HOPS` only to the actual number of trusted hops in front of the app. For multiple replicas, initialise each replica's SQLite index from the same memory revision and use gateway-wide rate limiting.

## Quick checks

```sh
npm run check
npm test
```

Try “LLP ya private limited, funding ke liye kaunsa better hai?”, “Is SISFS still open?”, and “Who is the current AI head?” A grounded answer should reflect the language, distinguish the historical SISFS window from an open call, and link to the official sources. E-Cell roster entries are dated by academic year.
