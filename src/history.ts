import { createHash } from "node:crypto";
import { enforceMediaBudget } from "./protocol.js";
import type { AcpContentBlock } from "./types.js";

interface AiSdkPromptMessage {
  readonly role: string;
  readonly content: unknown;
}

/**
 * Extracts only the user/assistant conversation messages (never OpenCode's system prompt,
 * so Antigravity keeps its own native system prompt and built-in tools intact!).
 */
export function extractConversationMessages(prompt: readonly unknown[]): AiSdkPromptMessage[] {
  const messages: AiSdkPromptMessage[] = [];
  for (const item of prompt) {
    if (!item || typeof item !== "object") continue;
    const msg = item as AiSdkPromptMessage;
    if (msg.role === "user" || msg.role === "assistant") {
      messages.push(msg);
    }
  }
  return messages;
}

export function hashMessages(messages: readonly AiSdkPromptMessage[]): string {
  const hash = createHash("sha256");
  for (const msg of messages) {
    hash.update(msg.role);
    hash.update("\0");
    hash.update(extractPlainText(msg.content));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * Extracts ACP content blocks from the latest user message (for resumed ACP sessions,
 * where Antigravity already holds its own conversation history!).
 */
export function latestUserBlocks(messages: readonly AiSdkPromptMessage[]): AcpContentBlock[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "user") {
      return enforceMediaBudget(messageToContentBlocks(msg.content));
    }
  }
  return [{ type: "text", text: "Continue." }];
}

/**
 * Builds a clean, bounded (<= 32 KiB) plain-text handoff when starting a brand-new
 * Antigravity ACP session mid-conversation (e.g., after switching from another provider).
 * Drops foreign tool protocol blocks and reasoning so Antigravity sees clean context.
 */
export function buildFreshSessionBlocks(
  messages: readonly AiSdkPromptMessage[],
  maxContextBytes = 32 * 1024,
): AcpContentBlock[] {
  const lastUserIndex = findLastUserIndex(messages);
  if (lastUserIndex <= 0) {
    return latestUserBlocks(messages);
  }

  const prior = messages.slice(0, lastUserIndex);
  const current = messages[lastUserIndex];
  const transcriptLines: string[] = [];

  for (const msg of prior) {
    const text = extractPlainText(msg.content).trim();
    if (!text) continue;
    const speaker = msg.role === "user" ? "User" : "Assistant";
    transcriptLines.push(`${speaker}: ${text}`);
  }

  const blocks: AcpContentBlock[] = [];
  if (transcriptLines.length > 0) {
    let summary = transcriptLines.join("\n\n");
    if (Buffer.byteLength(summary, "utf8") > maxContextBytes) {
      // Keep the most recent context within budget without splitting UTF-8 code points.
      summary = sliceUtf8Tail(summary, maxContextBytes);
      summary = `[Earlier conversation truncated]\n\n${summary}`;
    }
    blocks.push({
      type: "text",
      text: `<prior_conversation_context>\n${summary}\n</prior_conversation_context>`,
    });
  }

  if (current) {
    blocks.push(...messageToContentBlocks(current.content));
  }

  return enforceMediaBudget(blocks.length > 0 ? blocks : [{ type: "text", text: "Continue." }]);
}

export function deriveLocalTitle(prompt: readonly unknown[]): string {
  const messages = extractConversationMessages(prompt);
  const firstUser = messages.find((m) => m.role === "user");
  const raw = firstUser ? extractPlainText(firstUser.content) : "";
  const cleaned = raw
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Gemini Agent Session";
  return cleaned.length > 64 ? `${cleaned.slice(0, 61).trimEnd()}...` : cleaned;
}

function findLastUserIndex(messages: readonly AiSdkPromptMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return i;
  }
  return -1;
}

function extractPlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

function messageToContentBlocks(content: unknown): AcpContentBlock[] {
  if (typeof content === "string") {
    return content.trim() ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];

  const blocks: AcpContentBlock[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;

    if (rec.type === "text" && typeof rec.text === "string" && rec.text.length > 0) {
      blocks.push({ type: "text", text: rec.text });
      continue;
    }

    if (rec.type === "file" || rec.type === "image") {
      const mimeType =
        (typeof rec.mediaType === "string" && rec.mediaType) ||
        (typeof rec.mimeType === "string" && rec.mimeType) ||
        "";
      const data = rec.data ?? rec.image;

      if (typeof data === "string" && data.startsWith("file://")) {
        blocks.push({
          type: "resource_link",
          uri: data,
          name: typeof rec.filename === "string" ? rec.filename : "attachment",
          ...(mimeType ? { mimeType } : {}),
        });
        continue;
      }

      const base64 = toBase64(data);
      if (base64 && mimeType.startsWith("image/")) {
        blocks.push({ type: "image", data: base64, mimeType });
      } else if (base64 && mimeType.startsWith("audio/")) {
        blocks.push({ type: "audio", data: base64, mimeType });
      } else if (typeof data === "string" && data.trim()) {
        blocks.push({ type: "text", text: `[Attached file: ${mimeType || "file"}]` });
      }
    }
  }

  return blocks;
}

function toBase64(data: unknown): string | undefined {
  if (typeof data === "string") {
    const dataUrlMatch = /^data:[^;]+;base64,(.+)$/i.exec(data);
    return dataUrlMatch ? dataUrlMatch[1] : data;
  }
  if (data instanceof Uint8Array) {
    return Buffer.from(data).toString("base64");
  }
  return undefined;
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let start = buf.byteLength - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so we start on a valid code point.
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start).toString("utf8");
}
