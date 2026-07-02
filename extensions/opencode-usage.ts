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
 * Daily aggregates persist to ~/.omp/agent/opencode-usage.json across sessions.
 * Session totals reconstruct from the session branch on startup (resume/fork/tree-safe).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { promises as fs } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** One day's aggregated OpenCode usage. */
interface DailyUsage {
  inputTokens: number;
  outputTokens: number;
  calls: number;
  costUsd: number;
}

/** Per-session running totals (in-memory only). */
interface SessionTotals {
  inputTokens: number;
  outputTokens: number;
  calls: number;
  costUsd: number;
}

/** Cross-session persistence shape (~/.omp/agent/opencode-usage.json). */
interface UsageDb {
  version: 1;
  daily: Record<string, DailyUsage>;
  settings: {
    weeklyLimitTokens: number;
    monthlyLimitTokens: number;
  };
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
  week: UsageWindow;
  month: UsageWindow;
  allTime: UsageWindow;
  limits: { weekly: number; monthly: number };
}

/** Providers this extension tracks. Static table → Record. */
const OPENCODE_PROVIDERS: Record<string, true> = {
  "opencode-go": true,
  "opencode-zen": true,
};

const DATA_PATH = join(homedir(), ".omp", "agent", "opencode-usage.json");
const DEFAULT_WEEKLY_LIMIT = 1_000_000;
const DEFAULT_MONTHLY_LIMIT = 4_000_000;
const MAX_DAILY_ENTRIES = 1000;
const SAVE_DEBOUNCE_MS = 2000;
const BLOCKS = "▉▊▋▌▍▎▏";

function defaultDb(): UsageDb {
  return {
    version: 1,
    daily: {},
    settings: { weeklyLimitTokens: DEFAULT_WEEKLY_LIMIT, monthlyLimitTokens: DEFAULT_MONTHLY_LIMIT },
  };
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

function dateKey(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

class UsageStore {
  #db: UsageDb = defaultDb();
  #session: SessionTotals = { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0 };
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  #dirty = false;

  async load(): Promise<void> {
    try {
      const raw = await fs.readFile(DATA_PATH, "utf8");
      const parsed = JSON.parse(raw) as UsageDb;
      if (parsed && parsed.version === 1 && parsed.daily && parsed.settings) {
        this.#db = parsed;
      }
    } catch {
      // Missing or corrupt file — start fresh.
      this.#db = defaultDb();
    }
    this.trimOldEntries();
  }

  /** Drop daily entries older than MAX_DAILY_ENTRIES days. */
  private trimOldEntries(): void {
    const keys = Object.keys(this.#db.daily).sort();
    if (keys.length <= MAX_DAILY_ENTRIES) return;
    const cutoff = keys.length - MAX_DAILY_ENTRIES;
    for (let i = 0; i < cutoff; i++) {
      delete this.#db.daily[keys[i]];
    }
    this.#dirty = true;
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

    const key = dateKey();
    const day = this.#db.daily[key] ?? { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0 };
    day.inputTokens += inputTokens;
    day.outputTokens += outputTokens;
    day.calls += 1;
    day.costUsd += costUsd;
    this.#db.daily[key] = day;
    this.scheduleSave();
  }

  setLimits(weekly: number, monthly: number): void {
    this.#db.settings.weeklyLimitTokens = weekly;
    this.#db.settings.monthlyLimitTokens = monthly;
    this.scheduleSave();
  }

  getSessionUsage(): SessionTotals {
    return { ...this.#session };
  }

  private rollingWindow(days: number): UsageWindow {
    let inputTokens = 0, outputTokens = 0, calls = 0, costUsd = 0;
    const today = new Date();
    for (let i = 0; i < days; i++) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const e = this.#db.daily[dateKey(d)];
      if (e) {
        inputTokens += e.inputTokens;
        outputTokens += e.outputTokens;
        calls += e.calls;
        costUsd += e.costUsd;
      }
    }
    return { inputTokens, outputTokens, calls, costUsd, totalTokens: inputTokens + outputTokens };
  }

  getToday(): UsageWindow {
    const e = this.#db.daily[dateKey()];
    if (!e) return { inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0, totalTokens: 0 };
    return { ...e, totalTokens: e.inputTokens + e.outputTokens };
  }

  getRollingWeek(): UsageWindow {
    return this.rollingWindow(7);
  }

  getRollingMonth(): UsageWindow {
    return this.rollingWindow(30);
  }

  getAllTime(): UsageWindow {
    let inputTokens = 0, outputTokens = 0, calls = 0, costUsd = 0;
    for (const e of Object.values(this.#db.daily)) {
      inputTokens += e.inputTokens;
      outputTokens += e.outputTokens;
      calls += e.calls;
      costUsd += e.costUsd;
    }
    return { inputTokens, outputTokens, calls, costUsd, totalTokens: inputTokens + outputTokens };
  }

  getLimits(): { weekly: number; monthly: number } {
    return { weekly: this.#db.settings.weeklyLimitTokens, monthly: this.#db.settings.monthlyLimitTokens };
  }

  buildReport(): UsageReport {
    return {
      session: this.getSessionUsage(),
      today: this.getToday(),
      week: this.getRollingWeek(),
      month: this.getRollingMonth(),
      allTime: this.getAllTime(),
      limits: this.getLimits(),
    };
  }

  /** Debounced atomic write. */
  private scheduleSave(): void {
    this.#dirty = true;
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = undefined;
      void this.flush();
    }, SAVE_DEBOUNCE_MS);
  }

  async flush(): Promise<void> {
    if (!this.#dirty) return;
    this.#dirty = false;
    const content = JSON.stringify(this.#db, null, 2);
    const tmp = `${DATA_PATH}.tmp`;
    try {
      await fs.writeFile(tmp, content, "utf8");
      await fs.rename(tmp, DATA_PATH);
    } catch {
      // Keep running in-memory; next save retries.
      this.#dirty = true;
    }
  }
}

export default function opencodeUsage(pi: ExtensionAPI): void {
  const store = new UsageStore();
  pi.setLabel("OpenCode Usage");

  const renderStatus = (ctx: { ui: { setStatus: (key: string, text: string | undefined) => void } }): void => {
    const session = store.getSessionUsage();
    const week = store.getRollingWeek();
    const month = store.getRollingMonth();
    const limits = store.getLimits();
    const status =
      `opencode: ${formatTokens(session.inputTokens + session.outputTokens)}`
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
      `7-day:    ${r.week.calls} calls | ${formatTokens(r.week.totalTokens)}/${formatTokens(r.limits.weekly)} tok | ${progressBar(r.week.totalTokens, r.limits.weekly, 10)}`,
      `30-day:   ${r.month.calls} calls | ${formatTokens(r.month.totalTokens)}/${formatTokens(r.limits.monthly)} tok | ${progressBar(r.month.totalTokens, r.limits.monthly, 10)}`,
      `All-time: ${r.allTime.calls} calls | ${formatTokens(r.allTime.totalTokens)} tok | $${r.allTime.costUsd.toFixed(4)}`,
    ];
    ctx.ui.setWidget("opencode-report", lines, { placement: "aboveEditor" });
  };

  pi.on("session_start", async (_event, ctx) => {
    await store.load();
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

  pi.on("session_shutdown", () => {
    void store.flush();
  });

  pi.registerCommand("usage", {
    description: "Show usage statistics: /usage -opencode [--json|--reset|limit <weekly> <monthly>]",
    handler: async (args, ctx) => {
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const USAGE = "Usage: /usage -opencode [--json|--reset|limit <weekly> <monthly>]";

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

      const limitIdx = tokens.indexOf("limit");
      if (limitIdx !== -1) {
        const values = tokens.slice(limitIdx + 1).filter((t) => !t.startsWith("-"));
        if (values.length < 2) {
          ctx.ui.notify("Usage: /usage -opencode limit <weekly> <monthly>", "warning");
          return;
        }
        const w = Number.parseInt(values[0], 10);
        const m = Number.parseInt(values[1], 10);
        if (!Number.isNaN(w) && !Number.isNaN(m) && w > 0 && m > 0) {
          store.setLimits(w, m);
          ctx.ui.notify(`Limits set: weekly=${w.toLocaleString()}, monthly=${m.toLocaleString()}`, "info");
          if (ctx.hasUI) renderStatus(ctx);
        } else {
          ctx.ui.notify("Usage: /usage -opencode limit <weekly> <monthly> (positive integers)", "warning");
        }
        return;
      }

      renderReport(ctx);
    },
  });
}
