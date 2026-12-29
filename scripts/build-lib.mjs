import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "dist");

const entryPoints = {
  lib: path.join(rootDir, "src", "lib.ts"),
  middleware: path.join(rootDir, "src", "middleware.ts"),
  "adapters/express": path.join(rootDir, "src", "adapters", "express.ts"),
  x402: path.join(rootDir, "src", "x402.ts"),
  rpc: path.join(rootDir, "src", "rpc.ts"),
  client: path.join(rootDir, "src", "client.ts"),
  "sessions-routes": path.join(rootDir, "src", "sessions-routes.ts"),
  widget: path.join(rootDir, "src", "widget.ts"),
};

async function main() {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  await esbuild.build({
    entryPoints,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    outdir: outDir,
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    external: ["hono", "hono/*", "uqr"],
  });

  console.log(`Built library ESM bundles into ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
