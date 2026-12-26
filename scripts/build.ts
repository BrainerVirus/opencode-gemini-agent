#!/usr/bin/env bun
// Builds dist/index.js, dist/model.js, and dist/login.js as node ESM modules.
// @opencode/plugin is provided by the OpenCode server at runtime and stays external.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "dist");
mkdirSync(DIST, { recursive: true });

for (const entry of ["src/index.ts", "src/model.ts", "src/login.ts"]) {
  const result = spawnSync(
    "bun",
    [
      "build",
      join(ROOT, entry),
      "--outdir",
      DIST,
      "--target",
      "node",
      "--format",
      "esm",
      "--external",
      "@opencode/plugin",
    ],
    { encoding: "utf8", cwd: ROOT },
  );
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) {
    throw new Error(`bun build ${entry} failed (exit ${result.status ?? "unknown"})`);
  }
}

const dts = spawnSync("bunx", ["tsc", "-p", "tsconfig.json", "--emitDeclarationOnly"], {
  encoding: "utf8",
  cwd: ROOT,
});
if (dts.stdout) process.stdout.write(dts.stdout);
if (dts.stderr) process.stderr.write(dts.stderr);
if (dts.status !== 0) {
  throw new Error(`tsc --emitDeclarationOnly failed (exit ${dts.status ?? "unknown"})`);
}

console.log("Built dist/index.js, dist/model.js, dist/login.js and declarations.");
