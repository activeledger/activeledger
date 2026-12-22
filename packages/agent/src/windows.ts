/*
 * MIT License (MIT)
 * Copyright (c) 2018 Activeledger
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * Action windows (time locks): when state-changing actions may be approved
 * or applied, from the host's agent config only. Reads are never limited.
 */

export const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Every state-changing action the windows apply to when `actions` is not given */
export const WINDOWED_ACTIONS = ["update", "rollback", "pause", "restart", "config.change", "build.raise", "owner.invite", "owner.remove", "owner.roles", "test-noop"];

export interface ActionWindow {
  days: string[];
  /** Minutes from midnight; end exclusive. An end at or before the start runs into the next day */
  start: number;
  end: number;
}

export interface ActionWindows {
  timezone: string;
  windows: ActionWindow[];
  actions: string[];
}

const minutes = (hhmm: string): number => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) throw new Error(`actionWindows hours must be HH:MM-HH:MM (${hhmm})`);
  return Number(m[1]) * 60 + Number(m[2]);
};

/** Parses `actionWindows` from the agent config; undefined when absent. Throws on anything it cannot read */
export const parseActionWindows = (raw: unknown): ActionWindows | undefined => {
  if (raw === undefined || raw === null) return undefined;
  const r = raw as any;
  if (typeof r !== "object" || typeof r.timezone !== "string" || !Array.isArray(r.windows) || r.windows.length === 0) {
    throw new Error("actionWindows needs a timezone and at least one window");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: r.timezone });
  } catch {
    throw new Error(`actionWindows timezone is not known (${r.timezone})`);
  }
  const windows = r.windows.slice(0, 32).map((w: any) => {
    if (!w || !Array.isArray(w.days) || !w.days.length || !w.days.every((d: unknown) => typeof d === "string" && DAYS.includes(d))) {
      throw new Error(`actionWindows days must be names from ${DAYS.join(", ")}`);
    }
    const [from, to] = String(w.hours ?? "").split("-");
    return { days: [...new Set<string>(w.days)], start: minutes(from), end: minutes(to ?? "") };
  });
  if (r.actions !== undefined && !(Array.isArray(r.actions) && r.actions.every((a: unknown) => typeof a === "string"))) {
    throw new Error("actionWindows actions must be a list of action names");
  }
  return { timezone: r.timezone, windows, actions: r.actions ?? WINDOWED_ACTIONS };
};

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The day name and minute of the day at `at` in `timezone` */
export const localTime = (timezone: string, at: Date): { day: string; minute: number } => {
  let f = formatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    formatters.set(timezone, f);
  }
  const parts = Object.fromEntries(f.formatToParts(at).map((p) => [p.type, p.value]));
  return { day: parts.weekday, minute: Number(parts.hour) * 60 + Number(parts.minute) };
};

/** True when `at` falls inside one of the windows */
export const windowOpen = (w: ActionWindows, at: Date): boolean => {
  const { day, minute } = localTime(w.timezone, at);
  const yesterday = DAYS[(DAYS.indexOf(day) + 6) % 7];
  return w.windows.some((x) =>
    x.start < x.end
      ? x.days.includes(day) && minute >= x.start && minute < x.end
      : (x.days.includes(day) && minute >= x.start) || (x.days.includes(yesterday) && minute < x.end)
  );
};

/** The next time a window opens after `from`, to the minute, looking up to 8 days ahead */
export const nextOpening = (w: ActionWindows, from: Date): Date | undefined => {
  const start = Math.floor(from.getTime() / 60000) * 60000 + 60000;
  for (let t = start; t < start + 8 * 24 * 3600 * 1000; t += 60000) {
    if (windowOpen(w, new Date(t))) return new Date(t);
  }
  return undefined;
};

/** Why `action` may not be approved or applied at `at`, with the next opening; undefined when it may */
export const windowRefusal = (w: ActionWindows | undefined, action: string, at: Date): { reason: string; next: string | null } | undefined => {
  if (!w || !w.actions.includes(action) || windowOpen(w, at)) return undefined;
  const next = nextOpening(w, at);
  const local = next ? new Intl.DateTimeFormat("en-GB", { timeZone: w.timezone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(next) : null;
  return {
    reason: next ? `outside this node's action window; the next window opens ${local} (${w.timezone})` : "outside this node's action window, and no window opens in the next 8 days",
    next: next ? next.toISOString() : null,
  };
};
