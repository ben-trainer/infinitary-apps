import type { PushedWindow } from "../quota/pushedQuota";

/**
 * Reads the Antigravity program's print-mode usage report
 * (`agy -p /usage --output-format json`): one JSON document whose
 * `command.data.groups` each name a family of models and hold its limits
 * (`buckets`), each with a `window` ("weekly"), the `remaining_fraction`
 * of it and its `reset_time`. The vendor's own description says models share
 * a weekly limit within their group, so each group's week is its own pool:
 * the Gemini group's limit becomes the `seven_day` plan window the rest of
 * the app already reads (docs/quota.md), and the Claude and GPT group's
 * becomes a `model:claude` window that bounds only its own models
 * (`providerScopes`), so a spent Gemini week does not stop Claude work
 * (docs/antigravity-client.md, "The allowance"). A group's five-hour limit
 * and a limit with any other window name are left out, and a report with no
 * limit, or one whose groups or limits are not lists, reads as nothing,
 * never as an empty allowance, so the last reading stays.
 */
export function parseUsageReport(stdout: string, now: number): PushedWindow[] | undefined {
  const report = parse(stdout);
  if (report?.command?.name !== "usage") return undefined;
  const windows = new Map<string, PushedWindow>();
  const groups = report.command.data?.groups;
  for (const group of (Array.isArray(groups) ? groups : []) as (Group | null)[]) {
    const windowId = groupWindowId(group);
    if (!windowId) continue;
    for (const bucket of group && Array.isArray(group.buckets) ? group.buckets : []) {
      const window = readBucket(bucket, now, windowId);
      if (window && !windows.has(window.windowId)) windows.set(window.windowId, window);
    }
  }
  return windows.size > 0 ? [...windows.values()] : undefined;
}

type Group = { name?: unknown; buckets?: unknown };

/** The plan window each named group's weekly limit feeds; another group is left out. */
const GROUP_WINDOWS: readonly [RegExp, string][] = [
  [/gemini/i, "seven_day"],
  [/claude/i, "model:claude"],
];

function groupWindowId(group: Group | null): string | undefined {
  const name = group?.name;
  if (typeof name !== "string") return undefined;
  return GROUP_WINDOWS.find(([pattern]) => pattern.test(name))?.[1];
}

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

/** The program's limit name this report reads: its weekly limit. */
const WEEKLY = "weekly";

function readBucket(value: unknown, now: number, windowId: string): PushedWindow | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const bucket = value as Bucket;
  if (bucket.window !== WEEKLY) return undefined;
  const remaining = bucket.remaining_fraction;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return undefined;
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
