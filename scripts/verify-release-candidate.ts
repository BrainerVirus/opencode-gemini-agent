#!/usr/bin/env bun
// Pack-only release gate: builds and packs a local tarball and checks its payload.
// Never publishes or tags.
import { execSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const REQUIRED = [
  "dist/index.js",
  "dist/model.js",
  "dist/login.js",
  "dist/index.d.ts",
  "gui/plugin.toml",
  "gui/init.ts",
  "gui/icons/subagents.svg",
  "package.json",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
];
const FORBIDDEN = ["tests/", "docs/", ".github/", "src/", "scripts/"];

const dir = mkdtempSync(join(tmpdir(), "gemini-agent-pack-"));
try {
  execSync(`npm pack --pack-destination ${JSON.stringify(dir)}`, {
    cwd: ROOT,
    stdio: "pipe",
    encoding: "utf8",
  });
  const tgz = readdirSync(dir).find((file) => file.endsWith(".tgz"));
  if (!tgz) throw new Error("npm pack produced no tarball");
  const tgzPath = join(dir, tgz);
  const listing = execSync(`tar -tzf ${JSON.stringify(tgzPath)}`, {
    encoding: "utf8",
  });
  const files = listing
    .split("\n")
    .filter(Boolean)
    .map((file) => file.replace(/^package\//, ""));

  for (const needed of REQUIRED) {
    if (!files.includes(needed)) {
      throw new Error(`tarball missing required file: ${needed}`);
    }
  }
  for (const banned of FORBIDDEN) {
    if (files.some((file) => file === banned || file.startsWith(banned))) {
      throw new Error(`tarball must not include: ${banned}`);
    }
  }

  const pkgJson = JSON.parse(
    execSync(`tar -xzOf ${JSON.stringify(tgzPath)} package/package.json`, {
      encoding: "utf8",
    }),
  ) as { name?: string; version?: string };

  console.log(`verified ${tgz} (${files.length} files, ${pkgJson.name}@${pkgJson.version})`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
