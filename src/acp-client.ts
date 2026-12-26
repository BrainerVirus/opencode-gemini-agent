import { type ChildProcess, spawn } from "node:child_process";
import type {
  AcpInitializeResult,
  AcpPermissionRequest,
  AcpSessionUpdate,
  PluginConfig,
} from "./types.js";
import {
  buildAgyAcpArgs,
  buildAgyEnvironment,
  prepareIsolatedProfile,
  resolveAgyExecutable,
  resolveIsolatedProfileDir,
} from "./env.js";

export class AcpRpcError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(error: { message?: string; code?: number; data?: unknown } | string) {
    super(typeof error === "string" ? error : (error.message ?? "ACP RPC error"));
    this.name = "AcpRpcError";
    if (typeof error !== "string") {
      this.code = error.code;
      this.data = error.data;
    }
  }
}

export interface AcpSessionListener {
  onUpdate(update: AcpSessionUpdate): void;
  onPermission(request: AcpPermissionRequest): Promise<string | undefined>;
  onExit(error: Error): void;
}

export interface AcpClientOptions {
  readonly config: PluginConfig;
  readonly version: string;
  readonly cwd?: string;
  readonly spawnProcess?: typeof spawn;
}

interface PendingRpc {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

/**
 * Stdio JSON-RPC 2.0 client for the unmodified local `agy acp` binary.
 *
 * Follows T3 Code's ACP architecture:
 * - Honest `clientInfo` (`opencode-gemini-agent`).
 * - `clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }`
 *   so Antigravity keeps its native incremental diff edits and terminal sandbox.
 * - Never touches, reads, copies, or forwards Google OAuth tokens.
 */
export class AcpClient {
  readonly listeners = new Map<string, AcpSessionListener>();
  #child: ChildProcess | undefined;
  #ready: Promise<AcpInitializeResult> | undefined;
  #initializeResult: AcpInitializeResult | undefined;
  #buffer = "";
  #nextId = 0;
  #pending = new Map<number, PendingRpc>();
  #config: PluginConfig;
  #version: string;
  #cwd: string | undefined;
  #spawn: typeof spawn;
  #stderrTail = "";

  constructor(options: AcpClientOptions) {
    this.#config = options.config;
    this.#version = options.version;
    this.#cwd = options.cwd;
    this.#spawn = options.spawnProcess ?? spawn;
  }

  get running(): boolean {
    return this.#child !== undefined;
  }

  get initializeResult(): AcpInitializeResult | undefined {
    return this.#initializeResult;
  }

  get stderrTail(): string {
    return this.#stderrTail;
  }

  start(): Promise<AcpInitializeResult> {
    if (this.#ready) return this.#ready;

    let profileDir: string | undefined;
    if (this.#config.isolatedProfile) {
      profileDir = resolveIsolatedProfileDir(this.#config);
      prepareIsolatedProfile(profileDir, this.#config.authMethod);
    }

    const command = resolveAgyExecutable(this.#config);
    const args = buildAgyAcpArgs({
      isolatedProfile: this.#config.isolatedProfile,
      profileDir,
      disableTelemetry: this.#config.disableTelemetry,
      sandbox: this.#config.sandbox,
      processPerSession: this.#config.processPerSession,
    });
    const env = buildAgyEnvironment({
      authMethod: this.#config.authMethod,
      isolatedProfile: this.#config.isolatedProfile,
      profileDir,
    });

    const child = this.#spawn(command, args, {
      cwd: this.#cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child = child;
    this.#stderrTail = "";

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.#onStdout(chunk));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.#stderrTail = (this.#stderrTail + chunk).slice(-8_192);
    });

    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });

    child.once("error", (error) => this.#handleExit(child, error));
    child.once("exit", (code, signal) => {
      const reason =
        signal !== null
          ? `agy acp exited after signal ${signal}`
          : `agy acp exited with code ${code ?? "unknown"}`;
      this.#handleExit(child, new Error(reason));
    });

    this.#ready = Promise.race([
      this.request<AcpInitializeResult>("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          // T3 Code optimization: advertising writeTextFile swaps incremental diffs for whole-file writes.
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: "opencode-gemini-agent",
          title: "OpenCode Gemini Agent",
          version: this.#version,
        },
      }).then((result) => {
        this.#initializeResult = result;
        return result;
      }),
      exited.then(() => {
        throw new Error(
          `Could not start Antigravity CLI (${command}). Install agy >= 1.5.22 and sign in with \`agy\` or \`agy acp --login\`.`,
        );
      }),
    ]);

    this.#ready.catch(() => this.stop());
    return this.#ready;
  }

  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const child = this.#child;
    if (!child || !child.stdin) {
      return Promise.reject(new Error("Antigravity ACP server is not running."));
    }
    const id = ++this.#nextId;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, {
        resolve: resolve as (result: unknown) => void,
        reject,
      });
      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.#child?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  stop(reason = "Antigravity ACP server stopped"): void {
    const child = this.#child;
    if (child) this.#handleExit(child, new Error(reason));
    try {
      child?.kill();
    } catch {
      // Ignore kill errors if already exited.
    }
  }

  #handleExit(child: ChildProcess, error: Error): void {
    if (this.#child !== child) return;
    this.#child = undefined;
    this.#ready = undefined;
    this.#initializeResult = undefined;
    this.#buffer = "";
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    for (const listener of this.listeners.values()) listener.onExit(error);
    this.listeners.clear();
  }

  #onStdout(chunk: string): void {
    this.#buffer += chunk;
    let newlineIndex = this.#buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.#buffer.slice(0, newlineIndex).trim();
      this.#buffer = this.#buffer.slice(newlineIndex + 1);
      newlineIndex = this.#buffer.indexOf("\n");
      if (!line) continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // Ignore non-JSON preamble lines (e.g. auth links printed to stdout).
        continue;
      }
      this.#handleMessage(message);
    }
  }

  #handleMessage(message: Record<string, unknown>): void {
    if (message.method === undefined) {
      const id = typeof message.id === "number" ? message.id : undefined;
      if (id === undefined) return;
      const pending = this.#pending.get(id);
      if (!pending) return;
      this.#pending.delete(id);
      if (message.error) {
        pending.reject(
          new AcpRpcError(message.error as { message?: string; code?: number; data?: unknown }),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    const params = message.params as Record<string, unknown> | undefined;
    const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
    const listener = sessionId ? this.listeners.get(sessionId) : undefined;

    if (message.method === "session/update" && params?.update) {
      listener?.onUpdate(params.update as AcpSessionUpdate);
      return;
    }

    if (message.id === undefined) return;

    if (message.method === "session/request_permission" && params) {
      const reqId = message.id;
      const request = params as unknown as AcpPermissionRequest;
      void this.#handlePermissionRequest(reqId, request, listener);
      return;
    }

    this.#writeRaw({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: `Method not supported: ${String(message.method)}` },
    });
  }

  async #handlePermissionRequest(
    id: unknown,
    request: AcpPermissionRequest,
    listener: AcpSessionListener | undefined,
  ): Promise<void> {
    try {
      const optionId = await listener?.onPermission(request);
      if (optionId) {
        this.#writeRaw({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: "selected", optionId } },
        });
        return;
      }
      const reject =
        request.options.find((opt) => opt.kind === "reject_once") ??
        request.options.find((opt) => opt.kind?.startsWith("reject"));
      if (reject) {
        this.#writeRaw({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: "selected", optionId: reject.optionId } },
        });
      } else {
        this.#writeRaw({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: "cancelled" } },
        });
      }
    } catch {
      this.#writeRaw({
        jsonrpc: "2.0",
        id,
        result: { outcome: { outcome: "cancelled" } },
      });
    }
  }

  #writeRaw(payload: Record<string, unknown>): void {
    try {
      this.#child?.stdin?.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore write failures if child already exited.
    }
  }
}
