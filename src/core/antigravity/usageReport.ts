import type { PushedWindow } from "../quota/pushedQuota";

/**
 * Reads the Antigravity program's print-mode usage report
 * (`agy -p /usage --output-format json`): one JSON document whose
 * `command.data.groups` each name a family of models and hold its limits
 * (`buckets`), each with a `window` ("weekly"), the `remaining_fraction`
 * of it and its `reset_time`. The Gemini group's weekly limit becomes the
 * `seven_day` plan window the rest of the app already reads (docs/quota.md);
 * the Claude and GPT group has windows of its own (a week and five hours),
 * which the account's one plan window does not show, so it is left out
 * here rather than folded into a meter that would then match neither pool.
 * A limit of another length is left out, and a report with no Gemini limit,
 * or one whose groups or limits are not lists, reads as nothing, never as an
 * empty allowance, so the last reading stays.
 */
export function parseUsageReport(stdout: string, now: number): PushedWindow[] | undefined {
  const report = parse(stdout);
  if (report?.command?.name !== "usage") return undefined;
  const windows = new Map<string, PushedWindow>();
  const groups = report.command.data?.groups;
  for (const group of (Array.isArray(groups) ? groups : []) as (Group | null)[]) {
    if (typeof group?.name !== "string" || !/gemini/i.test(group.name)) continue;
    for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
      const window = readBucket(bucket, now);
      if (window && !windows.has(window.windowId)) windows.set(window.windowId, window);
    }
  }
  return windows.size > 0 ? [...windows.values()] : undefined;
}

type Group = { name?: unknown; buckets?: unknown };

type Bucket = { window?: unknown; remaining_fraction?: unknown; reset_time?: unknown };

type UsageReport = {
  command?: {
    name?: unknown;
    data?: { groups?: unknown };
  };
};

function parse(stdout: string): UsageReport | undefined {
  try {
    const value: unknown = JSON.parse(stdout);
    return typeof value === "object" && value !== null ? (value as UsageReport) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The program's window names, as the plan windows the app reads. A Map, so
 * a name such as "constructor" finds nothing rather than an object's own
 * inherited member.
 */
const WINDOWS: ReadonlyMap<string, string> = new Map([["weekly", "seven_day"]]);

function readBucket(value: unknown, now: number): PushedWindow | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const bucket = value as Bucket;
  if (typeof bucket.window !== "string") return undefined;
  const windowId = WINDOWS.get(bucket.window);
  const remaining = bucket.remaining_fraction;
  if (!windowId || typeof remaining !== "number" || !Number.isFinite(remaining)) return undefined;
  const utilization = Math.min(1, Math.max(0, 1 - remaining));
  const resetsAt =
    typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
  return {
    windowId,
    status: utilization >= 1 ? "rejected" : "allowed",
    utilization,
    ...(Number.isNaN(resetsAt) ? {} : { resetsAt }),
    at: now,
  };
}
