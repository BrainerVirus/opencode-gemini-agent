import { AcpClient } from "./acp-client.js";
import { loadPluginConfig } from "./config.js";
import { resolveAuthMethodId } from "./protocol.js";
import { getPluginVersion } from "./version.js";

/**
 * Standalone sign-in helper invoked by OpenCode's `command` integration method.
 * Delegates 100% of authentication to Google's unmodified `agy acp` binary.
 * Never reads, parses, or stores Google OAuth tokens.
 */
async function main(): Promise<void> {
  const config = loadPluginConfig();
  const client = new AcpClient({
    config,
    version: getPluginVersion(),
  });

  const timeout = AbortSignal.timeout(5 * 60_000);
  const onAbort = () => client.stop("Antigravity sign-in timed out.");
  timeout.addEventListener("abort", onAbort, { once: true });

  try {
    const init = await client.start();
    const methodId = resolveAuthMethodId(config.authMethod, init);
    await client.request("authenticate", { methodId });
    // OpenCode stores stdout of a command login method as a connection marker (never a Google token).
    process.stdout.write("agy-connected\n");
  } finally {
    timeout.removeEventListener("abort", onAbort);
    client.stop();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
