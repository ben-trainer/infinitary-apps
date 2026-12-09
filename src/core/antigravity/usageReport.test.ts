import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseUsageReport } from "./usageReport";

/**
 * Intent: the captain's choice that Antigravity's Claude models draw on the
 * plan's Claude and GPT pool, so a spent Gemini week must not stop them
 * (docs/antigravity-client.md, "The allowance"), and INF-3776's approved
 * plan that the Antigravity allowance comes from the program's own usage
 * report and reads nothing rather than a wrong reading. The fixture is the
 * program's real answer to `agy -p /usage --output-format json`, with its
 * conversation id replaced.
 */

const REPORT = readFileSync("tests/fixtures/antigravity/usage-report.json", "utf8");
const NOW = Date.parse("2026-11-12T05:40:00Z");

describe("the Antigravity usage report", () => {
  it("reads each group's weekly limit as its own window: the Gemini one as the plan's, the Claude one as its pool's", () => {
    const windows = parseUsageReport(REPORT, NOW);

    expect(windows?.map((window) => window.windowId)).toEqual(["seven_day", "model:claude"]);
    const weekly = windows?.find((window) => window.windowId === "seven_day");
    expect(weekly?.status).toBe("allowed");
    expect(weekly?.utilization).toBeCloseTo(1 - 0.9783080220222473);
    expect(weekly?.resetsAt).toBe(Date.parse("2026-11-19T02:32:13Z"));
    expect(weekly?.at).toBe(NOW);
    const claude = windows?.find((window) => window.windowId === "model:claude");
    expect(claude?.status).toBe("allowed");
    expect(claude?.utilization).toBe(0);
    expect(claude?.resetsAt).toBe(Date.parse("2026-11-19T05:53:45Z"));
    expect(claude?.at).toBe(NOW);
  });

  it("reads a spent Gemini limit as refused while the Claude pool keeps its room", () => {
    const spent = REPORT.replace("0.9783080220222473", "0");
    const windows = parseUsageReport(spent, NOW);

    expect(windows?.find((window) => window.windowId === "seven_day")).toMatchObject({
      status: "rejected",
      utilization: 1,
    });
    expect(windows?.find((window) => window.windowId === "model:claude")).toMatchObject({
      status: "allowed",
      utilization: 0,
    });
  });

  it("reads the Claude group alone when the report names no Gemini group", () => {
    const withoutGemini = JSON.parse(REPORT);
    withoutGemini.command.data.groups = withoutGemini.command.data.groups.slice(1);

    const windows = parseUsageReport(JSON.stringify(withoutGemini), NOW);
    expect(windows?.map((window) => window.windowId)).toEqual(["model:claude"]);
  });

  it("reads nothing from an answer that is not the usage report", () => {
    expect(parseUsageReport("", NOW)).toBeUndefined();
    expect(parseUsageReport("Please sign in", NOW)).toBeUndefined();
    const withoutGroups = JSON.parse(REPORT);
    withoutGroups.command.data.groups = [];
    expect(parseUsageReport(JSON.stringify(withoutGroups), NOW)).toBeUndefined();
  });

  it("reads nothing, rather than throwing, when the groups or their limits are not lists", () => {
    // A malformed report keeps the last reading: it must never break the read.
    const groupsNotList = JSON.parse(REPORT);
    groupsNotList.command.data.groups = { gemini: true };
    expect(parseUsageReport(JSON.stringify(groupsNotList), NOW)).toBeUndefined();
    const bucketsNotList = JSON.parse(REPORT);
    for (const group of bucketsNotList.command.data.groups) group.buckets = { weekly: 0.5 };
    expect(parseUsageReport(JSON.stringify(bucketsNotList), NOW)).toBeUndefined();
  });

  it("leaves out a window whose name it does not know, even one an object carries itself", () => {
    // A window id goes to the quota store as text; only "weekly" is known.
    const unknown = JSON.parse(REPORT);
    for (const group of unknown.command.data.groups) {
      group.buckets = ["constructor", "toString", "five_hour"].map((window) => ({
        ...group.buckets[0],
        window,
      }));
    }
    expect(parseUsageReport(JSON.stringify(unknown), NOW)).toBeUndefined();
  });
});
