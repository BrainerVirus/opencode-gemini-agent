import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

interface TrackedSubagent {
  id: string;
  toolCallId: string;
  conversationId?: string;
  role: string;
  typeName?: string;
  kind: "subagent" | "swarm";
  status: "running" | "completed" | "failed" | "cancelled";
  model?: string;
  promptPreview?: string;
  lastOutput: string;
  startedAt: number;
  updatedAt: number;
  completedAt: number | null;
}

interface TrackedPlanEntry {
  content: string;
  status: "pending" | "in_progress" | "completed" | "failed" | "skipped";
  priority?: string;
}

interface SessionActivitySnapshot {
  sessionId: string;
  mode?: string;
  subagents: TrackedSubagent[];
  activeSubagentCount: number;
  plan: TrackedPlanEntry[];
  updatedAt: number;
}

interface ActivityState {
  status: "idle" | "loading" | "ready" | "error";
  attempt: number;
  sessions: SessionActivitySnapshot[];
  activeSubagentCount: number;
  pillLabel: string;
  updatedAt: number;
  error: string;
}

const PANEL_ID = "subagents";
const RPC_ID = "gemini-agent-activity";
const MIN_REFRESH_GAP_MS = 1_500;

// Frozen style objects are decoded once by Rune and reused across frames.
const S_PANEL_ROOT = Object.freeze({
  w: "full" as const,
  h: "full" as const,
  minH: 0,
});
const S_PANEL_HEADER = Object.freeze({
  w: "full" as const,
  px: 14,
  py: 10,
  align: "center" as const,
  justify: "between" as const,
  gap: 8,
});
const S_HEADER_LEFT = Object.freeze({
  align: "center" as const,
  gap: 8,
  minW: 0,
  shrink: true,
});
const S_HEADER_TITLE = Object.freeze({
  size: 13,
  weight: "medium" as const,
  color: "text-strong" as const,
  truncate: true,
  shrink: true,
});
const S_SCROLL_BODY = Object.freeze({
  w: "full" as const,
  grow: 1,
  shrink: true,
  minH: 0,
  scrollY: true,
  px: 14,
  py: 12,
  gap: 12,
});
const S_DIVIDER = Object.freeze({ color: "border-weak" as const });
const S_SECTION_COL = Object.freeze({ w: "full" as const, minW: 0, gap: 6 });
const S_SECTION_TITLE = Object.freeze({
  size: 12,
  weight: "medium" as const,
  color: "text-weak" as const,
  noWrap: true,
});
const S_CARD_FRAME = Object.freeze({
  direction: "col" as const,
  w: "full" as const,
  fill: "surface-1" as const,
  border: "border-weak" as const,
  borderWidth: 1,
  radius: 8,
  clip: true,
});
const S_EMPTY_FRAME = Object.freeze({
  direction: "col" as const,
  w: "full" as const,
  px: 14,
  py: 12,
  gap: 4,
  fill: "surface-1" as const,
  border: "border-weak" as const,
  borderWidth: 1,
  radius: 8,
  clip: true,
});
const S_ROW_COL = Object.freeze({ w: "full" as const, px: 12, py: 10, gap: 6 });
const S_ROW_TOP = Object.freeze({
  w: "full" as const,
  minW: 0,
  align: "center" as const,
  justify: "between" as const,
  gap: 8,
});
const S_ROW_LEFT = Object.freeze({
  align: "center" as const,
  gap: 6,
  minW: 0,
  shrink: true,
});
const S_ROW_ROLE = Object.freeze({
  size: 13,
  weight: "medium" as const,
  color: "text-strong" as const,
  truncate: true,
  shrink: true,
});
const S_META_TEXT = Object.freeze({
  size: 11,
  tabular: true,
  noWrap: true,
  color: "text-weaker" as const,
});
const S_PROMPT_TEXT = Object.freeze({
  w: "full" as const,
  size: 12,
  color: "text-weak" as const,
  wrap: true,
});
const S_OUTPUT_TEXT = Object.freeze({
  w: "full" as const,
  size: 12,
  color: "text-base" as const,
  wrap: true,
});
const S_PLAN_ROW = Object.freeze({
  w: "full" as const,
  px: 12,
  py: 8,
  align: "start" as const,
  gap: 8,
});
const S_PLAN_TEXT = Object.freeze({
  w: "full" as const,
  size: 12,
  color: "text-base" as const,
  wrap: true,
  shrink: true,
});
const S_PLAN_DONE = Object.freeze({
  w: "full" as const,
  size: 12,
  color: "text-weaker" as const,
  wrap: true,
  shrink: true,
});
const S_FOOTER = Object.freeze({
  w: "full" as const,
  px: 14,
  py: 8,
  align: "center" as const,
  justify: "between" as const,
  gap: 8,
});
const S_FOOTER_TEXT = Object.freeze({
  size: 11,
  color: "text-weaker" as const,
  noWrap: true,
});

function formatDuration(startedAt: number, completedAt: number | null, now: number): string {
  const end = completedAt ?? now;
  const secs = Math.max(0, Math.floor((end - startedAt) / 1_000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

function formatUpdatedAgo(updatedAt: number, now: number): string {
  if (!updatedAt) return "";
  const secs = Math.max(0, Math.floor((now - updatedAt) / 1_000));
  if (secs < 10) return "Updated just now";
  if (secs < 60) return `Updated ${secs}s ago`;
  return `Updated ${Math.floor(secs / 60)}m ago`;
}

function badgeForStatus(status: TrackedSubagent["status"]): { text: string; variant: string } {
  if (status === "running") return { text: "Running", variant: "accent" };
  if (status === "completed") return { text: "Done", variant: "success" };
  if (status === "failed") return { text: "Failed", variant: "danger" };
  return { text: "Stopped", variant: "neutral" };
}

function planMarker(status: TrackedPlanEntry["status"]): { symbol: string; color: string } {
  if (status === "completed") return { symbol: "✓", color: "status-success" };
  if (status === "in_progress") return { symbol: "●", color: "text-strong" };
  if (status === "failed") return { symbol: "✕", color: "status-danger" };
  if (status === "skipped") return { symbol: "–", color: "text-weaker" };
  return { symbol: "○", color: "text-weaker" };
}

function renderSubagentList(subagents: TrackedSubagent[], now: number) {
  const rows: any[] = [];
  for (let i = 0; i < subagents.length; i++) {
    const sub = subagents[i];
    if (i > 0) rows.push(ui.divider(S_DIVIDER));
    const badge = badgeForStatus(sub.status);
    const leftItems: any[] = [
      ui.text(sub.role, S_ROW_ROLE),
      ui.badge({ text: badge.text, variant: badge.variant }),
    ];
    if (sub.model) {
      leftItems.push(ui.badge({ text: sub.model, variant: "neutral" }));
    }

    const colItems: any[] = [
      ui.row(S_ROW_TOP, [
        ui.row(S_ROW_LEFT, leftItems),
        ui.text(formatDuration(sub.startedAt, sub.completedAt, now), S_META_TEXT),
      ]),
    ];

    if (sub.promptPreview) {
      colItems.push(ui.text(sub.promptPreview, S_PROMPT_TEXT));
    }
    if (sub.lastOutput && sub.lastOutput !== sub.status) {
      colItems.push(ui.text(sub.lastOutput, S_OUTPUT_TEXT));
    }

    rows.push(ui.col(S_ROW_COL, colItems));
  }
  return ui.frame(S_CARD_FRAME, rows);
}

function renderPlanCard(plan: TrackedPlanEntry[]) {
  const rows: any[] = [];
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    if (i > 0) rows.push(ui.divider(S_DIVIDER));
    const marker = planMarker(step.status);
    rows.push(
      ui.row(S_PLAN_ROW, [
        ui.text(marker.symbol, { size: 12, color: marker.color, noWrap: true }),
        ui.text(step.content, step.status === "completed" ? S_PLAN_DONE : S_PLAN_TEXT),
      ]),
    );
  }
  return ui.frame(S_CARD_FRAME, rows);
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Layout = ctx.GetService("Layout");
  const Store = ctx.GetService("Store");

  const showPill = Store.Value<boolean>("show-subagent-pill", true);
  const changed = ctx.CreateSignal();

  let state: ActivityState = {
    status: "idle",
    attempt: 0,
    sessions: [],
    activeSubagentCount: 0,
    pillLabel: "",
    updatedAt: 0,
    error: "",
  };

  let lastFetchAt = 0;

  function refresh(force: boolean) {
    const now = Date.now();
    if (!force && state.status === "loading") return;
    if (!force && now - lastFetchAt < MIN_REFRESH_GAP_MS) return;
    if (!Server.IsLive()) return;

    lastFetchAt = now;
    const attempt = state.attempt + 1;
    state = {
      status: "loading",
      attempt,
      sessions: state.sessions,
      activeSubagentCount: state.activeSubagentCount,
      pillLabel: state.pillLabel,
      updatedAt: state.updatedAt,
      error: "",
    };
    changed.Fire();

    task.spawn(async () => {
      try {
        const res = await Server.RpcAsync(RPC_ID, "read", {});
        if (state.attempt !== attempt) return;
        if (!res || !res.ok) {
          state = {
            status: "error",
            attempt,
            sessions: state.sessions,
            activeSubagentCount: state.activeSubagentCount,
            pillLabel: state.pillLabel,
            updatedAt: state.updatedAt,
            error: "Could not read Gemini Agent activity.",
          };
          changed.Fire();
          return;
        }
        const out = res.json?.output ?? res.json ?? {};
        const sessions: SessionActivitySnapshot[] = Array.isArray(out.sessions) ? out.sessions : [];
        const activeCount =
          typeof out.activeSubagentCount === "number" ? out.activeSubagentCount : 0;
        const pillLabel =
          activeCount === 1
            ? "1 Gemini subagent"
            : activeCount > 1
              ? `${activeCount} Gemini subagents`
              : "";

        state = {
          status: "ready",
          attempt,
          sessions,
          activeSubagentCount: activeCount,
          pillLabel,
          updatedAt: Date.now(),
          error: "",
        };
        changed.Fire();
      } catch (err: any) {
        if (state.attempt !== attempt) return;
        state = {
          status: "error",
          attempt,
          sessions: state.sessions,
          activeSubagentCount: state.activeSubagentCount,
          pillLabel: state.pillLabel,
          updatedAt: state.updatedAt,
          error: err?.message ? String(err.message) : "Failed to load Gemini Agent activity.",
        };
        changed.Fire();
      }
    });
  }

  function findSnapshotForSession(sessionId?: string): SessionActivitySnapshot | null {
    if (sessionId) {
      for (let i = 0; i < state.sessions.length; i++) {
        if (state.sessions[i].sessionId === sessionId) return state.sessions[i];
      }
    }
    return state.sessions.length > 0 ? state.sessions[0] : null;
  }

  function togglePanel() {
    Layout.TogglePanel(PANEL_ID);
    refresh(true);
  }

  // Native right-hand panel scoped to the active session.
  ctx.AddPanel({
    id: PANEL_ID,
    title: "Gemini Subagents",
    render: (view, props: { sessionId?: string } | undefined) => {
      const sid = props?.sessionId || "";
      const live = Server.IsLive();
      const ver = `${sid}:${state.status}:${state.attempt}:${state.updatedAt}:${live}:${changed.Version()}`;
      return view.Memo("gemini-subagents-panel", ver, () => {
        const now = Date.now();
        const snap = findSnapshotForSession(sid);
        const isCurrentSession = Boolean(snap && (!sid || snap.sessionId === sid));

        const headerLeft: any[] = [ui.text("Gemini Agent Activity", S_HEADER_TITLE)];
        if (snap?.mode) {
          headerLeft.push(ui.badge({ text: snap.mode, variant: "neutral" }));
        }

        const header = ui.row(S_PANEL_HEADER, [
          ui.row(S_HEADER_LEFT, headerLeft),
          ui.button({
            text: "Refresh",
            variant: "ghost",
            size: "small",
            loading: state.status === "loading",
            disabled: !live,
            onPress: view.Handler(() => refresh(true)),
          }),
        ]);

        const bodyChildren: any[] = [];

        if (state.error && !snap) {
          bodyChildren.push(ui.frame(S_EMPTY_FRAME, [ui.text(state.error, S_PROMPT_TEXT)]));
        } else if (!snap || (snap.subagents.length === 0 && snap.plan.length === 0)) {
          bodyChildren.push(
            ui.frame(S_EMPTY_FRAME, [
              ui.text("No Antigravity subagents active", S_ROW_ROLE),
              ui.text(
                "When a Gemini Agent session spawns Antigravity subagents, swarm workers, or a live task plan, they appear here in real time.",
                S_PROMPT_TEXT,
              ),
            ]),
          );
        } else {
          if (!isCurrentSession) {
            bodyChildren.push(
              ui.text("Showing latest active Gemini Agent session", S_SECTION_TITLE),
            );
          }

          if (snap.subagents.length > 0) {
            const activeCount = snap.activeSubagentCount;
            const heading =
              activeCount > 0
                ? `Subagents (${activeCount} running · ${snap.subagents.length} total)`
                : `Subagents (${snap.subagents.length})`;
            bodyChildren.push(
              ui.col(S_SECTION_COL, [
                ui.text(heading, S_SECTION_TITLE),
                renderSubagentList(snap.subagents, now),
              ]),
            );
          }

          if (snap.plan.length > 0) {
            bodyChildren.push(
              ui.col(S_SECTION_COL, [
                ui.text(`Plan (${snap.plan.length} steps)`, S_SECTION_TITLE),
                renderPlanCard(snap.plan),
              ]),
            );
          }
        }

        const footerText =
          state.status === "loading"
            ? "Refreshing…"
            : formatUpdatedAgo(state.updatedAt, now) || "Idle";

        return ui.col(S_PANEL_ROOT, [
          header,
          ui.divider(S_DIVIDER),
          ui.col(S_SCROLL_BODY, bodyChildren),
          ui.divider(S_DIVIDER),
          ui.row(S_FOOTER, [ui.text(footerText, S_FOOTER_TEXT)]),
        ]);
      });
    },
  });

  // Auto-hiding composer pill: returns null (0 visual clutter) when no subagents are running.
  ctx.AddComposerPill({
    id: "gemini-subagents-pill",
    order: 85,
    show: () => {
      if (!showPill.Get() || state.activeSubagentCount <= 0) return null;
      return {
        icon: "subagents",
        label: state.pillLabel,
        title: "Click to inspect running Antigravity subagents and live plan (Ctrl+Cmd+G)",
      };
    },
    run: () => togglePanel(),
  });

  // Command palette entry, hotkey, and slash command.
  ctx.AddCommand({
    id: "subagents",
    title: "Gemini Agent: Subagents & Plan",
    description: "Toggle the live Antigravity subagents and task plan panel",
    keywords: "gemini antigravity subagents swarm plan activity",
    section: "session",
    bind: "ctrl+mod+g",
    slash: { name: "agy-agents" },
    run: () => togglePanel(),
  });

  // Settings › Plugins toggle.
  ctx.AddSetting({
    id: "show-subagent-pill",
    title: "Show active Gemini subagents pill",
    description:
      "Display an auto-hiding pill above the prompt bar when Antigravity subagents are running",
    keywords: "gemini antigravity subagents pill",
    render: (view) =>
      ui.switch({
        checked: showPill.Get(),
        onChange: view.Handler((ev: any) => {
          showPill.Set(Boolean(ev.checked));
          changed.Fire();
        }),
      }),
  });

  // Push-driven updates (zero polling timers; 0% CPU when idle).
  if (typeof Server.OnEvent === "function") {
    Server.OnEvent(`rpc.${RPC_ID}.updated`, { allServers: true }).Connect(() => {
      refresh(false);
    });
    Server.OnEvent(`${RPC_ID}.updated`, { allServers: true }).Connect(() => {
      refresh(false);
    });
    Server.OnEvent("session.updated", { allServers: true }).Connect(() => {
      refresh(false);
    });
  }

  Server.Connected.Connect((connected) => {
    if (connected) refresh(true);
  });

  if (Server.IsLive()) {
    refresh(true);
  }
});
