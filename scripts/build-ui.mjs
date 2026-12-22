import { cp, mkdir } from "node:fs/promises";
import { build } from "esbuild";

await mkdir("dist/public", { recursive: true });
await cp("public", "dist/public", { recursive: true });
await build({
  entryPoints: ["src/client.ts", "src/fonts.css"],
  bundle: true,
  minify: true,
  format: "esm",
  target: "es2022",
  loader: { ".woff2": "file" },
  assetNames: "fonts/[name]-[hash]",
  outdir: "dist/public",
});
