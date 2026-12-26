#!/usr/bin/env bun
// After semantic-release, align package.json to the latest v* tag so protected
// `main` stays synchronized via an automated `chore(release)` PR.
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function git(args: string): string {
  return execSync(`git ${args}`, { cwd: ROOT, encoding: "utf8" }).trim();
}

const tag = git("tag --list 'v*' --sort=-v:refname").split("\n")[0]?.trim();
if (!tag) {
  console.log("no v* release tag found; skipping manifest sync");
  process.exit(0);
}

const version = tag.replace(/^v/, "");
const pkgPath = join(ROOT, "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
if (pkg.version === version) {
  console.log(`package.json already ${version}`);
  process.exit(0);
}

pkg.version = version;
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`aligned package.json to ${tag}`);
