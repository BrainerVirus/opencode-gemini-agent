import type {
  AcpPlanEntry,
  AcpSessionUpdate,
  NormalizedToolCall,
  SessionActivitySnapshot,
  TrackedPlanEntry,
  TrackedSubagent,
} from "./types.js";

const MAX_SUBAGENTS_PER_SESSION = 40;
const MAX_PLAN_ENTRIES = 50;
const MAX_PREVIEW_CHARS = 180;
const MAX_OUTPUT_CHARS = 320;
const EMIT_COALESCE_MS = 120;

export const ACTIVITY_RPC_ID = "gemini-agent-activity";

export const ACTIVITY_RPC = {
  id: ACTIVITY_RPC_ID,
  methods: {
    read: {
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          sessionId: { type: "string", maxLength: 256 },
        },
      },
      output: {
        type: "object",
        additionalProperties: true,
        required: ["sessions", "activeSubagentCount", "updatedAt"],
        properties: {
          sessions: { type: "array", items: { type: "object" } },
          activeSubagentCount: { type: "number" },
          updatedAt: { type: "number" },
        },
      },
    },
  },
  events: {
    updated: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["sessionId", "activeSubagentCount", "updatedAt"],
        properties: {
          sessionId: { type: "string" },
          activeSubagentCount: { type: "number" },
          updatedAt: { type: "number" },
        },
      },
    },
  },
} as const;

interface MutableSessionActivity {
  readonly sessionId: string;
  mode?: string;
  readonly subagents: Map<string, TrackedSubagent>;
  readonly byConversationId: Map<string, string>;
  plan: TrackedPlanEntry[];
  updatedAt: number;
}

export type ActivityListener = (event: {
  readonly sessionId: string;
  readonly activeSubagentCount: number;
  readonly updatedAt: number;
}) => void;

/**
 * Tracks read-only Antigravity ACP subagent, swarm, and plan telemetry per OpenCode session.
 * Zero polling: notifies subscribers via coalesced push events only when tracked state changes.
 */
export class SessionActivityTracker {
  readonly #sessions = new Map<string, MutableSessionActivity>();
  readonly #listeners = new Set<ActivityListener>();
  readonly #pendingEmit = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #now: () => number;

  constructor(options: { readonly now?: () => number } = {}) {
    this.#now = options.now ?? Date.now;
  }

  subscribe(listener: ActivityListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  deleteSession(sessionId: string): void {
    const timer = this.#pendingEmit.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.#pendingEmit.delete(sessionId);
    }
    if (this.#sessions.delete(sessionId)) {
      this.#emitNow(sessionId);
    }
  }

  clear(): void {
    for (const timer of this.#pendingEmit.values()) clearTimeout(timer);
    this.#pendingEmit.clear();
    this.#sessions.clear();
  }

  observeMode(sessionId: string, mode: string): void {
    const entry = this.#ensure(sessionId);
    if (entry.mode === mode) return;
    entry.mode = mode;
    entry.updatedAt = this.#now();
    this.#scheduleEmit(sessionId);
  }

  observePlan(sessionId: string, entries: readonly AcpPlanEntry[]): void {
    const entry = this.#ensure(sessionId);
    const normalized: TrackedPlanEntry[] = [];
    for (const raw of entries.slice(0, MAX_PLAN_ENTRIES)) {
      const content = typeof raw.content === "string" ? raw.content.trim() : "";
      if (!content) continue;
      normalized.push({
        content: clipText(content, MAX_PREVIEW_CHARS),
        status: normalizePlanStatus(raw.status),
        ...(typeof raw.priority === "string" && raw.priority.trim()
          ? { priority: raw.priority.trim() }
          : {}),
      });
    }
    entry.plan = normalized;
    entry.updatedAt = this.#now();
    this.#scheduleEmit(sessionId);
  }

  observeToolCall(sessionId: string, tool: NormalizedToolCall, rawUpdate?: AcpSessionUpdate): void {
    const rawInput = asRecord(rawUpdate?.rawInput) ?? tool.input;
    const lowerName = tool.name.toLowerCase();
    const isSend = lowerName === "send_message" || /\bsend_message\b/i.test(rawUpdate?.title ?? "");
    const isManage =
      lowerName === "manage_subagents" || /\bmanage_subagents\b/i.test(rawUpdate?.title ?? "");

    if (!tool.isSubagent && !tool.isSwarm && !isSend && !isManage) return;

    const entry = this.#ensure(sessionId);
    const now = this.#now();

    if (isSend) {
      const recipient = firstStr(rawInput, ["Recipient", "recipient"]);
      const msg = firstStr(rawInput, ["Message", "message"]);
      if (recipient) {
        const existingId = entry.byConversationId.get(recipient) ?? recipient;
        const existing = entry.subagents.get(existingId);
        if (existing) {
          entry.subagents.set(existingId, {
            ...existing,
            status: tool.status === "failed" ? "failed" : "running",
            ...(msg ? { lastOutput: `Message sent: ${clipText(msg, MAX_OUTPUT_CHARS)}` } : {}),
            updatedAt: now,
            completedAt: null,
          });
        } else {
          entry.subagents.set(existingId, {
            id: existingId,
            toolCallId: tool.toolCallId,
            conversationId: recipient,
            role: `Subagent ${recipient.slice(0, 8)}`,
            kind: "subagent",
            status: tool.status === "failed" ? "failed" : "running",
            ...(msg ? { promptPreview: clipText(msg, MAX_PREVIEW_CHARS) } : {}),
            lastOutput: clipText(tool.outputText, MAX_OUTPUT_CHARS),
            startedAt: now,
            updatedAt: now,
            completedAt: null,
          });
          entry.byConversationId.set(recipient, existingId);
        }
        this.#trimSubagents(entry);
        entry.updatedAt = now;
        this.#scheduleEmit(sessionId);
      }
      return;
    }

    if (isManage) {
      const action = firstStr(rawInput, ["Action", "action"])?.toLowerCase();
      if (action === "kill_all") {
        for (const [id, sub] of entry.subagents.entries()) {
          if (sub.status === "running") {
            entry.subagents.set(id, {
              ...sub,
              status: "cancelled",
              updatedAt: now,
              completedAt: now,
            });
          }
        }
        entry.updatedAt = now;
        this.#scheduleEmit(sessionId);
      } else if (action === "kill") {
        const ids = Array.isArray(rawInput.ConversationIds)
          ? rawInput.ConversationIds
          : Array.isArray(rawInput.conversationIds)
            ? rawInput.conversationIds
            : [];
        for (const cid of ids) {
          if (typeof cid !== "string") continue;
          const key = entry.byConversationId.get(cid) ?? cid;
          const sub = entry.subagents.get(key);
          if (sub) {
            entry.subagents.set(key, {
              ...sub,
              status: "cancelled",
              updatedAt: now,
              completedAt: now,
            });
          }
        }
        entry.updatedAt = now;
        this.#scheduleEmit(sessionId);
      }
      return;
    }

    if (tool.isSwarm) {
      const action = firstStr(rawInput, ["action", "Action"])?.toLowerCase();
      const workerName = firstStr(rawInput, ["name", "Name"]);
      if (action === "kill" && workerName) {
        const key = `swarm:${workerName}`;
        const existing = entry.subagents.get(key);
        if (existing) {
          entry.subagents.set(key, {
            ...existing,
            status: "cancelled",
            updatedAt: now,
            completedAt: now,
          });
          entry.updatedAt = now;
          this.#scheduleEmit(sessionId);
        }
        return;
      }
      const key = workerName ? `swarm:${workerName}` : tool.toolCallId;
      const existing = entry.subagents.get(key);
      const brief = firstStr(rawInput, ["brief", "Brief"]);
      const model = firstStr(rawInput, ["model", "Model"]);
      const status = resolveSubagentStatus(tool.status, tool.outputText, true);
      entry.subagents.set(key, {
        id: key,
        toolCallId: tool.toolCallId,
        role: workerName ? `Swarm: ${workerName}` : (existing?.role ?? "Swarm worker"),
        kind: "swarm",
        status,
        ...(model ? { model } : existing?.model ? { model: existing.model } : {}),
        ...(brief
          ? { promptPreview: clipText(brief, MAX_PREVIEW_CHARS) }
          : existing?.promptPreview
            ? { promptPreview: existing.promptPreview }
            : {}),
        lastOutput: clipText(tool.outputText, MAX_OUTPUT_CHARS),
        startedAt: existing?.startedAt ?? now,
        updatedAt: now,
        completedAt: status === "running" ? null : (existing?.completedAt ?? now),
      });
      this.#trimSubagents(entry);
      entry.updatedAt = now;
      this.#scheduleEmit(sessionId);
      return;
    }

    // Standard `invoke_subagent` / `start_subagent`
    const extractedConvId = extractConversationId(tool.outputText, rawUpdate?.rawOutput);
    const mappedId = extractedConvId ? entry.byConversationId.get(extractedConvId) : undefined;
    const key = mappedId ?? tool.toolCallId;
    const existing = entry.subagents.get(key);

    const role =
      firstStr(rawInput, ["Role", "role", "TypeName", "type_name"]) ??
      existing?.role ??
      cleanRoleTitle(rawUpdate?.title) ??
      "Subagent";
    const typeName = firstStr(rawInput, ["TypeName", "type_name"]) ?? existing?.typeName;
    const model = firstStr(rawInput, ["Model", "model"]) ?? existing?.model;
    const prompt = firstStr(rawInput, ["Prompt", "prompt"]);
    const isBackgroundLaunch =
      tool.status === "completed" &&
      (extractedConvId !== undefined ||
        /\b(?:launched|background|started)\b/i.test(tool.outputText));
    const status = resolveSubagentStatus(tool.status, tool.outputText, isBackgroundLaunch);

    const updated: TrackedSubagent = {
      id: key,
      toolCallId: tool.toolCallId,
      ...(extractedConvId
        ? { conversationId: extractedConvId }
        : existing?.conversationId
          ? { conversationId: existing.conversationId }
          : {}),
      role: clipText(role, 80),
      ...(typeName ? { typeName } : {}),
      kind: "subagent",
      status,
      ...(model ? { model } : {}),
      ...(prompt
        ? { promptPreview: clipText(prompt, MAX_PREVIEW_CHARS) }
        : existing?.promptPreview
          ? { promptPreview: existing.promptPreview }
          : {}),
      lastOutput: clipText(tool.outputText, MAX_OUTPUT_CHARS),
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
      completedAt: status === "running" ? null : (existing?.completedAt ?? now),
    };

    entry.subagents.set(key, updated);
    if (updated.conversationId) {
      entry.byConversationId.set(updated.conversationId, key);
    }
    this.#trimSubagents(entry);
    entry.updatedAt = now;
    this.#scheduleEmit(sessionId);
  }

  /**
   * Called when an Antigravity turn completes so background subagents that were already
   * awaited and finished don't linger forever if no explicit close event arrived.
   */
  observeTurnFinished(sessionId: string, finalText: string): void {
    const entry = this.#sessions.get(sessionId);
    if (!entry) return;
    // Only mark running subagents completed if the parent explicitly reports completion
    // rather than saying it is still waiting on background workers.
    const stillWaiting = /\b(?:running in background|waiting for|in progress|resumed)\b/i.test(
      finalText,
    );
    if (stillWaiting) return;
    const now = this.#now();
    let changed = false;
    for (const [id, sub] of entry.subagents.entries()) {
      if (sub.status === "running") {
        entry.subagents.set(id, {
          ...sub,
          status: "completed",
          updatedAt: now,
          completedAt: now,
        });
        changed = true;
      }
    }
    if (changed) {
      entry.updatedAt = now;
      this.#scheduleEmit(sessionId);
    }
  }

  read(sessionId?: string): {
    readonly sessions: SessionActivitySnapshot[];
    readonly activeSubagentCount: number;
    readonly updatedAt: number;
  } {
    const targetSessions = sessionId
      ? [this.#sessions.get(sessionId)].filter((s): s is MutableSessionActivity => s !== undefined)
      : [...this.#sessions.values()];

    const snapshots = targetSessions
      .map((s): SessionActivitySnapshot => {
        const subagents = [...s.subagents.values()].sort((a, b) => {
          const aRun = a.status === "running" ? 0 : 1;
          const bRun = b.status === "running" ? 0 : 1;
          if (aRun !== bRun) return aRun - bRun;
          return b.updatedAt - a.updatedAt;
        });
        const activeSubagentCount = subagents.filter((sub) => sub.status === "running").length;
        return {
          sessionId: s.sessionId,
          ...(s.mode ? { mode: s.mode } : {}),
          subagents,
          activeSubagentCount,
          plan: s.plan,
          updatedAt: s.updatedAt,
        };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);

    let activeSubagentCount = 0;
    let latestUpdatedAt = 0;
    for (const snap of snapshots) {
      activeSubagentCount += snap.activeSubagentCount;
      if (snap.updatedAt > latestUpdatedAt) latestUpdatedAt = snap.updatedAt;
    }

    return {
      sessions: snapshots,
      activeSubagentCount,
      updatedAt: latestUpdatedAt || this.#now(),
    };
  }

  #ensure(sessionId: string): MutableSessionActivity {
    let entry = this.#sessions.get(sessionId);
    if (!entry) {
      entry = {
        sessionId,
        subagents: new Map(),
        byConversationId: new Map(),
        plan: [],
        updatedAt: this.#now(),
      };
      this.#sessions.set(sessionId, entry);
    }
    return entry;
  }

  #trimSubagents(entry: MutableSessionActivity): void {
    if (entry.subagents.size <= MAX_SUBAGENTS_PER_SESSION) return;
    const ordered = [...entry.subagents.values()].sort((a, b) => a.updatedAt - b.updatedAt);
    for (const item of ordered) {
      if (entry.subagents.size <= MAX_SUBAGENTS_PER_SESSION) break;
      if (item.status === "running") continue;
      entry.subagents.delete(item.id);
      if (item.conversationId) entry.byConversationId.delete(item.conversationId);
    }
  }

  #scheduleEmit(sessionId: string): void {
    if (this.#listeners.size === 0) return;
    if (this.#pendingEmit.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.#pendingEmit.delete(sessionId);
      this.#emitNow(sessionId);
    }, EMIT_COALESCE_MS);
    timer.unref?.();
    this.#pendingEmit.set(sessionId, timer);
  }

  #emitNow(sessionId: string): void {
    if (this.#listeners.size === 0) return;
    const entry = this.#sessions.get(sessionId);
    let activeCount = 0;
    if (entry) {
      for (const sub of entry.subagents.values()) {
        if (sub.status === "running") activeCount++;
      }
    }
    const payload = {
      sessionId,
      activeSubagentCount: activeCount,
      updatedAt: entry?.updatedAt ?? this.#now(),
    };
    for (const listener of this.#listeners) {
      try {
        listener(payload);
      } catch {
        // Ignore listener errors.
      }
    }
  }
}

function resolveSubagentStatus(
  toolStatus: string,
  outputText: string,
  isBackgroundLaunch: boolean,
): TrackedSubagent["status"] {
  const lower = toolStatus.toLowerCase();
  if (lower === "failed" || lower === "error") return "failed";
  if (lower === "cancelled" || lower === "canceled") return "cancelled";
  if (lower === "completed") {
    if (isBackgroundLaunch && !/\b(?:finished|completed|done|failed|error)\b/i.test(outputText)) {
      return "running";
    }
    return "completed";
  }
  return "running";
}

function normalizePlanStatus(status: string | undefined): TrackedPlanEntry["status"] {
  const lower = (status ?? "").toLowerCase();
  if (lower === "completed" || lower === "done") return "completed";
  if (lower === "in_progress" || lower === "running" || lower === "active") return "in_progress";
  if (lower === "failed" || lower === "error") return "failed";
  if (lower === "skipped" || lower === "cancelled" || lower === "canceled") return "skipped";
  return "pending";
}

function extractConversationId(outputText: string, rawOutput?: unknown): string | undefined {
  const rec = asRecord(rawOutput);
  const direct = firstStr(rec, ["conversationId", "conversation_id", "sessionId", "session_id"]);
  if (direct) return direct;
  const match =
    /(?:conversationId|conversation_id|conversation)\s*[:=]\s*["']?([a-zA-Z0-9_-]{8,64})["']?/i.exec(
      outputText,
    );
  return match?.[1];
}

function cleanRoleTitle(title: string | undefined): string | undefined {
  if (!title) return undefined;
  const cleaned = title
    .replace(/^(?:Running|Run)\s+(?:invoke_subagent|start_subagent)\??\s*[-:–]?\s*/i, "")
    .trim();
  return cleaned || undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstStr(
  rec: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!rec) return undefined;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function clipText(text: string, limit: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (single.length <= limit) return single;
  return `${single.slice(0, limit - 1).trimEnd()}…`;
}
