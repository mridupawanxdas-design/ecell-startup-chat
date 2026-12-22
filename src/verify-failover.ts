import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generate, generationRoutes } from "./llm.js";

if (process.argv.includes("--serve")) {
  // Launch the probe in its own process so the public server keeps its normal configuration.
  const check = spawn(process.execPath, [fileURLToPath(import.meta.url)], { stdio: "inherit" });
  check.once("error", () => console.error("Could not launch the live failover check."));
  check.unref();
  await import("./server.js");
} else {
  await verify();
}

async function verify() {
  const configured = generationRoutes();
  const gemini = configured.filter(({ provider }) => provider === "gemini").slice(0, 2);
  const nemotron = configured.find(({ provider, model }) =>
    provider === "openrouter" && model.startsWith("nvidia/nemotron-3.5-lightning"));

  if (gemini.length !== 2 || !nemotron) {
    console.error("Failover check requires two Gemini keys and a Nemotron 3.5 Lightning route.");
    process.exitCode = 1;
  } else {
    // A missing model causes real Gemini errors without changing or invalidating either key.
    const routes = [...gemini.map((route) => ({ ...route, model: "ecell-failover-check-missing-model" })), nemotron];
    const fetchUpstream = globalThis.fetch;
    const attempts: { provider: string; status?: number }[] = [];
    globalThis.fetch = async (input, options) => {
      const hostname = new URL(String(input)).hostname;
      const attempt: { provider: string; status?: number } = {
        provider: hostname === "openrouter.ai" ? "Nemotron via OpenRouter" : "Gemini",
      };
      attempts.push(attempt);
      const response = await fetchUpstream(input, options);
      attempt.status = response.status;
      return response;
    };

    let passed = false;
    try {
      const reply = await generate(routes, "Reply in one short Hinglish sentence using the supplied evidence.", [{
        role: "user",
        parts: [{ text: "Source: NIDHI PRAYAS 2.0 supports turning an innovative idea into a prototype. Prototype help ke liye kaunsa programme dekhun?" }],
      }], AbortSignal.timeout(60_000));
      let text = reply.first;
      try {
        for await (const chunk of reply.stream) text += chunk;
      } finally {
        reply.close();
      }
      const firstRound = attempts.slice(0, 3);
      passed = firstRound.length === 3 && firstRound.slice(0, 2).every(
        ({ provider, status }) => provider === "Gemini" && status !== undefined && status >= 400,
      ) && firstRound[2].provider === "Nemotron via OpenRouter" &&
        attempts.at(-1)?.status === 200 && /pray[a-z]+/i.test(text);
    } catch {
      // Report only provider names and HTTP status codes.
    } finally {
      globalThis.fetch = fetchUpstream;
    }
    const summary = attempts.map(({ provider, status }) => provider + " " + (status ?? "no HTTP response")).join(" -> ");
    console.log("Live failover check " + (passed ? "PASS: " : "FAIL: ") + summary);
    if (!passed) process.exitCode = 1;
  }
}
