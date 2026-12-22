import { buildIndex } from "./retrieval.js";
try {
  console.log("Vector index ready for " + await buildIndex() + " knowledge sections.");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Indexing failed.");
  process.exitCode = 1;
}
