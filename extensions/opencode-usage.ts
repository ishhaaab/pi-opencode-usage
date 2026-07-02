/**
 * OpenCode Usage Tracker
 *
 * Tracks OpenCode provider (opencode-go, opencode-zen) token usage in-session:
 * - Live status bar with session totals + weekly/monthly progress bars
 * - /usage -opencode command for detailed report (session, today, 7-day, 30-day, all-time)
 * - /usage -opencode --json exports full report to a JSON file
 * - /usage -opencode --reset clears session counters
 * - /usage -opencode limit <weekly> <monthly> sets token limits
 *
 * Aggregates are queried from OMP's own stats.db (centralized, cross-session, always accurate).
 * Session totals reconstruct from the session branch + live message_end events.
 * Settings (limits) persist via session custom entries (recovered from getBranch()).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { promises as fs } from "node:fs";
import { Database } from "bun:sqlite";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Per-session running totals (in-memory only). */
interface SessionTotals {
  inputTokens: number;
  outputTokens: number;
  calls: number;
  costUsd: number;
}

/** Aggregated window result. */
interface UsageWindow {
  inputTokens: number;
  outputTokens: number;
  calls: number;
  costUsd: number;
  totalTokens: number;
}

/** Full report returned by buildReport(). */
interface UsageReport {
  session: SessionTotals;
  today: UsageWindow;
  rolling: UsageWindow;
  week: UsageWindow;
  month: UsageWindow;
  allTime: UsageWindow;
  limits: { rolling: number; weekly: number; monthly: number };
}

/** Settings shape stored as custom session entry. */
interface UsageSettings {
  rollingLimitTokens: number;
  weeklyLimitTokens: number;
  monthlyLimitTokens: number;
}

/** Providers this extension tracks. */
const OPENCODE_PROVIDERS: Record<string, true> = {
  "opencode-go": true,
  "opencode-zen": true,
};
const STATS_DB_PATH = join(homedir(), ".omp", "stats.db");

const DEFAULT_ROLLING_LIMIT = 50_000_000;
const DEFAULT_WEEKLY_LIMIT = 1_000_000;
const DEFAULT_MONTHLY_LIMIT = 4_000_000;
const BLOCKS = "▉▊▋▌▍▎▏";

function defaultSettings(): UsageSettings {
  return { rollingLimitTokens: DEFAULT_ROLLING_LIMIT, weeklyLimitTokens: DEFAULT_WEEKLY_LIMIT, monthlyLimitTokens: DEFAULT_MONTHLY_LIMIT };
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function progressBar(used: number, limit: number, width = 5): string {
  const pct = limit > 0 ? Math.min(used / limit, 1) : 0;
  const full = Math.floor(pct * width);
  const frac = Math.floor((pct * width - full) * 8);
  const filled = full + (frac > 0 ? 1 : 0);
  const bar = "█".repeat(full)
    + (frac > 0 ? BLOCKS[frac - 1] : "")
    + "░".repeat(Math.max(0, width - filled));
  return `${bar} ${Math.round(pct * 100)}%`;
}

/** Midnight UTC of the given date, in ms. */
function dayStartMs(d: Date = new Date()): number {
  const u = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  return u.getTime();
}

/** Query stats.db for aggregated opencode usage since `sinceMs` (inclusive). */
function queryStats(sinceMs: number): { inputTokens: number; outputTokens: number; totalTokens: number; calls: number; costUsd: number } | null {
  try {
    const db = new Database(STATS_DB_PATH, { readonly: true });
    try {
      const stmt = db.prepare(
        `SELECT COALESCE(SUM(input_tokens),0) AS input_tokens,
                COALESCE(SUM(output_tokens),0) AS output_tokens,
                COALESCE(SUM(total_tokens),0) AS total_tokens,
                COUNT(*) AS calls,
                COALESCE(SUM(cost_total),0) AS cost_total
         FROM messages
         WHERE provider IN ('opencode-go','opencode-zen')
         AND timestamp >= ?`,
      );
      const row = stmt.get(sinceMs) as { input_tokens: number; output_tokens: number; total_tokens: number; calls: number; cost_total: number } | undefined;
      stmt.finalize();
      if (!row) return null;
      return { inputTokens: row.input_tokens, outputTokens: row.output_tokens, totalTokens: row.total_tokens, calls: row.calls, costUsd: row.cost_total };
    } finally {
      db.close();
    }
  } catch (err) {
    console.error("[opencode-usage] stats.db query failed:", err);
    return null;
  }
}

class UsageStore {
  #session: SessionTotals = { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0 };
  #settings: UsageSettings = defaultSettings();

  /** Recover settings from the last "opencode-usage-settings" custom entry in the branch. */
  recoverSettings(entries: Iterable<{ type: string; customType?: string; data?: unknown }>): void {
    for (const entry of entries) {
      if (entry.type === "custom" && entry.customType === "opencode-usage-settings") {
        const d = entry.data as UsageSettings | undefined;
        if (d && typeof d.weeklyLimitTokens === "number" && typeof d.monthlyLimitTokens === "number") {
          this.#settings = { weeklyLimitTokens: d.weeklyLimitTokens, monthlyLimitTokens: d.monthlyLimitTokens };
        }
      }
    }
  }

  /** Reconstruct session totals from the session entry list (resume/tree-safe). */
  rebuildSession(entries: Iterable<{ type: string; message?: unknown }>): void {
    this.#session = { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0 };
    for (const entry of entries) {
      if (entry.type !== "message") continue;
      const msg = entry.message as { role?: string; provider?: string; usage?: { input?: number; output?: number; cost?: { total?: number } } } | undefined;
      if (!msg || msg.role !== "assistant") continue;
      if (!msg.provider || !OPENCODE_PROVIDERS[msg.provider]) continue;
      const u = msg.usage;
      if (!u) continue;
      this.#session.inputTokens += u.input ?? 0;
      this.#session.outputTokens += u.output ?? 0;
      this.#session.costUsd += u.cost?.total ?? 0;
      this.#session.calls += 1;
    }
  }

  resetSession(): void {
    this.#session = { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0 };
  }

  recordCall(inputTokens: number, outputTokens: number, costUsd: number): void {
    this.#session.inputTokens += inputTokens;
    this.#session.outputTokens += outputTokens;
    this.#session.costUsd += costUsd;
    this.#session.calls += 1;
  }

  setLimits(rolling: number, weekly: number, monthly: number): void {
    this.#settings = { rollingLimitTokens: rolling, weeklyLimitTokens: weekly, monthlyLimitTokens: monthly };
  }

  getSettings(): UsageSettings {
    return { ...this.#settings };
  }

  getSessionUsage(): SessionTotals {
    return { ...this.#session };
  }

  getToday(): UsageWindow {
    const r = queryStats(dayStartMs());
    if (!r) return { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0, totalTokens: 0 };
    return r;
  }

  getRolling(): UsageWindow {
    const r = queryStats(Date.now() - 5 * 60 * 60 * 1000);
    if (!r) return { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0, totalTokens: 0 };
    return r;
  }

  getRollingWeek(): UsageWindow {
    const r = queryStats(dayStartMs(new Date(Date.now() - 6 * 24 * 60 * 60 * 1000)));
    if (!r) return { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0, totalTokens: 0 };
    return r;
  }

  getRollingMonth(): UsageWindow {
    const r = queryStats(dayStartMs(new Date(Date.now() - 29 * 24 * 60 * 60 * 1000)));
    if (!r) return { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0, totalTokens: 0 };
    return r;
  }

  getAllTime(): UsageWindow {
    const r = queryStats(0);
    if (!r) return { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0, totalTokens: 0 };
    return r;
  }

  getLimits(): { rolling: number; weekly: number; monthly: number } {
    return { rolling: this.#settings.rollingLimitTokens, weekly: this.#settings.weeklyLimitTokens, monthly: this.#settings.monthlyLimitTokens };
  }

  buildReport(): UsageReport {
    return {
      session: this.getSessionUsage(),
      today: this.getToday(),
      rolling: this.getRolling(),
      week: this.getRollingWeek(),
      month: this.getRollingMonth(),
      allTime: this.getAllTime(),
      limits: this.getLimits(),
    };
  }
}

export default function opencodeUsage(pi: ExtensionAPI): void {
  const store = new UsageStore();
  pi.setLabel("OpenCode Usage");

  const renderStatus = (ctx: { ui: { setStatus: (key: string, text: string | undefined) => void } }): void => {
    const session = store.getSessionUsage();
    const rolling = store.getRolling();
    const week = store.getRollingWeek();
    const month = store.getRollingMonth();
    const limits = store.getLimits();
    const status =
      `opencode: ${formatTokens(session.inputTokens + session.outputTokens)}`
      + ` | r:${progressBar(rolling.totalTokens, limits.rolling)}`
      + ` | w:${progressBar(week.totalTokens, limits.weekly)}`
      + ` | m:${progressBar(month.totalTokens, limits.monthly)}`
      + ` | ${session.calls} calls`;
    ctx.ui.setStatus("opencode", status);
  };

  const renderReport = (ctx: { ui: { setWidget: (key: string, content: string[] | undefined, options?: { placement?: "aboveEditor" | "belowEditor" }) => void } }): void => {
    const r = store.buildReport();
    const lines = [
      "OpenCode Usage",
      `Session:  ${r.session.calls} calls | ${formatTokens(r.session.inputTokens)}↑ ${formatTokens(r.session.outputTokens)}↓ | $${r.session.costUsd.toFixed(4)}`,
      `Today:    ${r.today.calls} calls | ${formatTokens(r.today.totalTokens)} tok | $${r.today.costUsd.toFixed(4)}`,
      `Rolling (5h):  ${r.rolling.calls} calls | ${formatTokens(r.rolling.totalTokens)}/${formatTokens(r.limits.rolling)} tok | ${progressBar(r.rolling.totalTokens, r.limits.rolling, 10)}`,
      `7-day:         ${r.week.calls} calls | ${formatTokens(r.week.totalTokens)}/${formatTokens(r.limits.weekly)} tok | ${progressBar(r.week.totalTokens, r.limits.weekly, 10)}`,
      `30-day:        ${r.month.calls} calls | ${formatTokens(r.month.totalTokens)}/${formatTokens(r.limits.monthly)} tok | ${progressBar(r.month.totalTokens, r.limits.monthly, 10)}`,
      `All-time:      ${r.allTime.calls} calls | ${formatTokens(r.allTime.totalTokens)} tok | $${r.allTime.costUsd.toFixed(4)}`,
    ];
    ctx.ui.setWidget("opencode-report", lines, { placement: "aboveEditor" });
  };

  pi.on("session_start", async (_event, ctx) => {
    store.recoverSettings(ctx.sessionManager.getBranch());
    store.rebuildSession(ctx.sessionManager.getBranch());
    if (ctx.hasUI) {
      ctx.ui.notify("OpenCode usage tracker loaded", "info");
      renderStatus(ctx);
    }
  });

  pi.on("message_end", (event, ctx) => {
    const msg = event.message as { role?: string; provider?: string; usage?: { input?: number; output?: number; cost?: { total?: number } } };
    if (!msg || msg.role !== "assistant") return;
    if (!msg.provider || !OPENCODE_PROVIDERS[msg.provider]) return;
    const u = msg.usage;
    if (!u) return;
    store.recordCall(u.input ?? 0, u.output ?? 0, u.cost?.total ?? 0);
    if (ctx.hasUI) renderStatus(ctx);
  });

  pi.registerCommand("usage", {
    description: "Show usage statistics: /usage -opencode [--json|--reset|limit <r> <w> <m>|limit-pct <r%> <w%> <m%>]",
    handler: async (args, ctx) => {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const USAGE = "Usage: /usage -opencode [--json|--reset|limit <r> <w> <m>|limit-pct <r%> <w%> <m%>]";

      if (!tokens.includes("-opencode")) {
        ctx.ui.notify(USAGE, "warning");
        return;
      }

      if (tokens.includes("--json")) {
        const r = store.buildReport();
        const json = JSON.stringify(r, null, 2);
        const outPath = join(homedir(), ".omp", "agent", "opencode-usage-report.json");
        try {
          const tmpOut = `${outPath}.tmp`;
          await fs.writeFile(tmpOut, json, "utf8");
          await fs.rename(tmpOut, outPath);
          ctx.ui.notify(`JSON report written to ${outPath}`, "info");
        } catch {
          ctx.ui.notify("Failed to write JSON report", "error");
        }
        return;
      }

      if (tokens.includes("--reset")) {
        store.resetSession();
        if (ctx.hasUI) {
          ctx.ui.notify("Session counters reset", "info");
          renderStatus(ctx);
        }
        return;
      }

      const pctIdx = tokens.indexOf("limit-pct");
      if (pctIdx !== -1) {
        const values = tokens.slice(pctIdx + 1).filter((t) => !t.startsWith("-"));
        if (values.length < 3) {
          ctx.ui.notify("Usage: /usage -opencode limit-pct <rolling%> <weekly%> <monthly%>  (e.g. limit-pct 83 33 16)", "warning");
          return;
        }
        const rp = Number.parseFloat(values[0]);
        const wp = Number.parseFloat(values[1]);
        const mp = Number.parseFloat(values[2]);
        if (Number.isNaN(rp) || Number.isNaN(wp) || Number.isNaN(mp) || rp <= 0 || wp <= 0 || mp <= 0) {
          ctx.ui.notify("Usage: /usage -opencode limit-pct <rolling%> <weekly%> <monthly%>  (positive numbers)", "warning");
          return;
        }
        const rolling = store.getRolling();
        const week = store.getRollingWeek();
        const month = store.getRollingMonth();
        if (rolling.totalTokens === 0 || week.totalTokens === 0 || month.totalTokens === 0) {
          ctx.ui.notify("No usage data yet — can't compute limits from percentages", "warning");
          return;
        }
        const r = Math.round(rolling.totalTokens / (rp / 100));
        const w = Math.round(week.totalTokens / (wp / 100));
        const m = Math.round(month.totalTokens / (mp / 100));
        store.setLimits(r, w, m);
        pi.appendEntry("opencode-usage-settings", store.getSettings());
        ctx.ui.notify(`Limits computed: rolling=${r.toLocaleString()} (${rp}%), weekly=${w.toLocaleString()} (${wp}%), monthly=${m.toLocaleString()} (${mp}%)`, "info");
        if (ctx.hasUI) renderStatus(ctx);
        return;
      }

      const limitIdx = tokens.indexOf("limit");
      if (limitIdx !== -1) {
        const values = tokens.slice(limitIdx + 1).filter((t) => !t.startsWith("-"));
        if (values.length < 3) {
          ctx.ui.notify("Usage: /usage -opencode limit <rolling> <weekly> <monthly>", "warning");
          return;
        }
        const r = Number.parseInt(values[0], 10);
        const w = Number.parseInt(values[1], 10);
        const m = Number.parseInt(values[2], 10);
        if (!Number.isNaN(r) && !Number.isNaN(w) && !Number.isNaN(m) && r > 0 && w > 0 && m > 0) {
          store.setLimits(r, w, m);
          pi.appendEntry("opencode-usage-settings", store.getSettings());
          ctx.ui.notify(`Limits set: rolling=${r.toLocaleString()}, weekly=${w.toLocaleString()}, monthly=${m.toLocaleString()}`, "info");
          if (ctx.hasUI) renderStatus(ctx);
        } else {
          ctx.ui.notify("Usage: /usage -opencode limit <rolling> <weekly> <monthly> (positive integers)", "warning");
        }
        return;
      }

      renderReport(ctx);
    },
  });
}
