import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cachedVersion: string | undefined;

export function getPluginVersion(): string {
  if (cachedVersion) return cachedVersion;
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, "..", "package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    cachedVersion =
      typeof parsed.version === "string" && parsed.version.trim() ? parsed.version : "0.1.0";
  } catch {
    cachedVersion = "0.1.0";
  }
  return cachedVersion;
}
