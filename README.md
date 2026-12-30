# E-Cell Startup Chat

A multilingual chat app for founders and students at NIT Silchar. It follows the language and script of each question and checks its answers against dated notes on E-Cell, Indian startup registration and funding. If a detail cannot be confirmed, it gives the official E-Cell team inbox. The app is an independent project.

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

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). By default, local indexing is a separate command. The chat uses keyword retrieval when the vector index is missing, outdated, or an embedding request fails. `GET /api/health` exposes readiness, index status, and the counts for knowledge sections and indexed vectors. Gemini or OpenRouter credentials are required to generate replies. With `ECELL_PREVIEW=1` and no credentials, the app demonstrates the unconfirmed-answer message.

## How it works

- [E-Cell public-site audit](knowledge/ecell-site.md) and [startup and campus knowledge](knowledge/ecell-memory.md) are editable source notes. Each level-two section is one retrieval document. Individual competitions, rules, past gallery editions, recruitment and contacts have their own records where details were available. Source URL and verification date are kept in SQLite. After editing either file or changing the embedding model, run `npm run index` and restart the app.
- SQLite FTS5 retrieves exact terms and common Hinglish equivalents. Gemini Embedding 2 and sqlite-vec retrieve semantic matches from a 768-dimensional cosine index. Reciprocal rank fusion blends similarity, keyword and title-phrase results. The app passes up to five records for a specific title match and up to ten otherwise. The last ten completed messages supply conversational context. The semantic lookup uses a bounded, short-lived least-recently-used cache. [Hybrid search reference](https://qdrant.tech/documentation/search/hybrid-queries/) · [Gemini embedding formats](https://aistudio.google.com/docs/embeddings)
- Gemini 3.5 Flash-Lite is the default fast model. Gemini 3.6 Flash is an optional upgrade via `GEMINI_MODEL`. The system instruction in [src/system-prompt.md](src/system-prompt.md) is capped at 7,000 UTF-8 bytes at startup. Evidence and history are supplied separately from that instruction. [Gemini model docs](https://aistudio.google.com/docs/models)
- Generation tries the configured Gemini keys in order, then NVIDIA Nemotron 3.5 Lightning through OpenRouter. Nemotron defaults to the free endpoint. Set `OPENROUTER_MODEL` to choose another route. If the pool is exhausted and any error is transient, the app waits **2.5 seconds** and tries one more round, within the request deadline. Google shares API quotas across keys in the same project. [Gemini rate limits](https://aistudio.google.com/docs/rate-limits) · [OpenRouter model](https://openrouter.ai/nvidia/nemotron-3.5-lightning:free)
- The app validates the draft's evidence excerpts against retrieved text and asks a separate model call to check the factual claims. Unsupported or unverifiable answers yield the team contact instead. Answers are delivered only after the check and carry no citation markers or source links. The app limits request size, traffic, concurrent chats, input length and provider response time. Messages are stored in the active tab's session storage. The server sends the question, recent turns and selected excerpts to Gemini or OpenRouter and keeps no chat database.

## Deploy

Build and run the Docker image with Gemini credentials injected from your host. The image uses `ECELL_AUTO_INDEX=1` to rebuild a missing or outdated vector index in the background when keys are configured. Mount a persistent volume at `/app/data` to keep the index across restarts where supported. The [Render preview](https://ecell-startup-chat.onrender.com) uses the free service tier, which can sleep when idle. Configure your hosting proxy to stream response chunks. Set `TRUST_PROXY_HOPS` only to the actual number of trusted hops in front of the app. For multiple replicas, initialise each replica's SQLite index from the same memory revision and use gateway-wide rate limiting.


### Embed on the official E-Cell website

By default the app blocks cross-origin framing. To allow the official site's
floating widget, set this environment variable on the **chatbot host** and
redeploy the updated app:

```dotenv
ECELL_EMBED_ORIGINS=https://ecellnits.org,https://www.ecellnits.org
```

Only explicit HTTPS origins are accepted (HTTP is supported for localhost,
127.0.0.1 and [::1] during development). Do not include paths or wildcards.
When the list is empty, Helmet keeps same-origin iframe protection. When the
list is configured, the CSP `frame-ancestors` allowlist replaces the
`X-Frame-Options` header, which cannot express multiple permitted origins.
Do not configure the host/CDN to send a conflicting frame-blocking header.

The website team should set `NEXT_PUBLIC_CHATBOT_URL` to this deployment's
HTTPS URL and rebuild the website. The existing chat UI automatically switches
to a compact layout when framed. API requests are still same-origin to this
server, so no CORS changes or model credentials are required in the website.

To test locally with the Next.js site on port 3000:

```sh
npm ci
npm run build
ECELL_PREVIEW=1 PORT=3001 ECELL_EMBED_ORIGINS=http://localhost:3000 npm start
```

Open the website at `http://localhost:3000` with
`NEXT_PUBLIC_CHATBOT_URL=http://localhost:3001`. Use the normal host
environment secrets instead of preview mode to test real AI-provider replies.

## Quick checks

```sh
npm run check
npm test
```

Try “Bid-Wise ki registration deadline kya thi?”, “What were AdoShuffle's submission rules?”, and “When is the next Srijan?” The first two should use the named editions. The last should direct the user to the team unless a dated notice is available.
