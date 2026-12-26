import {
  AGENT_HEADER,
  DIRECTORY_HEADER,
  KIND_HEADER,
  PROVIDER_ID,
  RUNTIME_SYMBOL,
  SESSION_HEADER,
} from "./config.js";
import { isGeminiModelId } from "./protocol.js";
import type { GeminiAgentRuntime } from "./sessions.js";

export interface GeminiAgentModelOptions {
  readonly thoughtLevel?: string;
  readonly geminiOnly?: boolean;
}

interface StreamOptions {
  readonly prompt?: readonly unknown[];
  readonly headers?: Record<string, string | undefined>;
  readonly abortSignal?: AbortSignal;
}

/**
 * AI SDK v3 provider factory imported by OpenCode via `aisdk:file://.../model.js`.
 * OpenCode calls the first `create*` export and passes model/variant settings into `options`.
 */
export function createGeminiAgent(options: GeminiAgentModelOptions = {}) {
  return {
    languageModel: (modelId: string) => new GeminiAgentLanguageModel(modelId, options),
  };
}

class GeminiAgentLanguageModel {
  readonly specificationVersion = "v3";
  readonly provider = PROVIDER_ID;
  readonly supportedUrls: Record<string, RegExp[]> = {};
  readonly modelId: string;
  readonly #thoughtLevel?: string;

  constructor(modelId: string, options: GeminiAgentModelOptions) {
    if (options.geminiOnly && !isGeminiModelId(modelId)) {
      throw new Error(
        `Gemini Agent is configured with geminiOnly=true and will not dispatch non-Gemini model "${modelId}".`,
      );
    }
    this.modelId = modelId;
    this.#thoughtLevel = options.thoughtLevel;
  }

  async doGenerate(): Promise<never> {
    throw new Error(
      "Gemini Agent runs interactive streaming ACP turns and does not support doGenerate.",
    );
  }

  async doStream(
    options: StreamOptions,
  ): Promise<{ stream: ReadableStream<Record<string, unknown>> }> {
    const runtime = (globalThis as Record<symbol, GeminiAgentRuntime | undefined>)[RUNTIME_SYMBOL];
    if (!runtime) {
      throw new Error("The opencode-gemini-agent plugin is not loaded in this OpenCode server.");
    }

    const headers = options.headers ?? {};
    const kind = readHeader(headers, KIND_HEADER) ?? "primary";
    const abort = new AbortController();
    const signal = options.abortSignal
      ? AbortSignal.any([abort.signal, options.abortSignal])
      : abort.signal;

    let cancelled = false;
    let task: Promise<void> | undefined;

    const stream = new ReadableStream<Record<string, unknown>>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });
        task = runtime
          .runProviderTurn({
            kind,
            sessionID: readHeader(headers, SESSION_HEADER),
            directory: readHeader(headers, DIRECTORY_HEADER),
            agent: readHeader(headers, AGENT_HEADER),
            model: this.modelId,
            thoughtLevel: this.#thoughtLevel,
            prompt: options.prompt ?? [],
            signal,
            emit: (part) => {
              if (!cancelled) controller.enqueue(part);
            },
          })
          .then(
            () => {
              if (!cancelled) controller.close();
            },
            (error: unknown) => {
              if (!cancelled) controller.error(error);
            },
          );
      },
      cancel: () => {
        cancelled = true;
        abort.abort();
        return task;
      },
    });

    return { stream };
  }
}

function readHeader(headers: Record<string, string | undefined>, name: string): string | undefined {
  if (headers[name] !== undefined) return headers[name];
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && value !== undefined) return value;
  }
  return undefined;
}
