import type { BatchChange } from "@shared/batches";
import { describe, expect, it, vi } from "vitest";
import { AT, change, type Host, host, run, write } from "../../../tests/helpers/combineHost";
import { clashesWithBatch, combine, LEFT_OUT_WORDS, pushBatch } from "./combine";

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

// Integration budget (docs/test-cohorts.md): real git against a bare host, the slowest test took
// 2.6 s on the Mac, five times that rounded up.
vi.setConfig({ testTimeout: 15_000 });

// Intent: INF-10669's approved plan, from the captain's pick "a clash only in files a project
// marks generated no longer leaves a change out": in a project whose batches took a generated
// commit, a change whose merge with the batch clashes only in files both sides mark
// linguist-generated, and that both sides still hold, goes in with the batch's whole copy of
// those files; every other clash, and every clash where the batches never regenerated, stays
// out as before (docs/forge.md, "A clash only in generated files").

const GENERATED = "ui/CardHost.generated.js";
/** A generated file whose lines each change writes, far enough apart that git merges them alone. */
const card = (top: string, bottom: string) =>
  `// ${top}\n${"// generated\n".repeat(4)}// ${bottom}\n`;

/** Main marks the card file generated, as the project's `.gitattributes` does. */
function marked(at: Host): void {
  run(at.work, "checkout", "--quiet", "main");
  write(at.work, ".gitattributes", `${GENERATED} linguist-generated\n`);
  write(at.work, GENERATED, card("top", "bottom"));
  run(at.work, "add", "-A");
  run(at.work, "commit", "-m", "chore: generate the card host");
  run(at.work, "push", "origin", "HEAD:refs/heads/main");
}

const show = (at: Host, version: string, path: string) =>
  run(at.home, "show", `${version}:${path}`);

describe("an ordinary change that clashes with the batch", () => {
  const AHEAD = {
    taskId: "task-axis",
    title: "feat(chart): label the axis",
    files: { "src/axis.ts": "export const axis = 'x';\n", [GENERATED]: card("axis", "bottom") },
    approvedAt: 1_000,
  };
  const LATER = {
    taskId: "task-legend",
    title: "feat(chart): add a legend",
    files: {
      "src/legend.ts": "export const legend = true;\n",
      [GENERATED]: card("legend", "bottom"),
    },
    approvedAt: 2_000,
  };

  it("goes in with the batch's copy of a file both sides mark generated", async () => {
    const at = host();
    marked(at);
    const axis = change(at, AHEAD);
    const legend = change(at, LATER);

    const result = await combine({
      repoDir: at.home,
      defaultBranch: "main",
      changes: [axis, legend],
      at: AT,
      regenerates: true,
    });

    expect(result.leftOut).toEqual([]);
    const [first, second] = result.members;
    expect(first?.generatedKept).toBeUndefined();
    expect(second?.generatedKept).toEqual([GENERATED]);
    expect(show(at, result.head, GENERATED)).toBe(card("axis", "bottom").trim());
    expect(show(at, result.head, "src/legend.ts")).toBe("export const legend = true;");
    expect(show(at, result.head, "src/axis.ts")).toBe("export const axis = 'x';");
    expect(run(at.home, "diff", "--name-only", first?.commit as string, result.head)).toBe(
      "src/legend.ts",
    );
  });

  it("stays out in a project whose batches never regenerated", async () => {
    const at = host();
    marked(at);
    const axis = change(at, AHEAD);
    const legend = change(at, LATER);

    const result = await combine({
      repoDir: at.home,
      defaultBranch: "main",
      changes: [axis, legend],
      at: AT,
    });

    expect(result.members.map((member) => member.taskId)).toEqual(["task-axis"]);
    expect(result.leftOut).toEqual([
      {
        change: legend,
        reason: LEFT_OUT_WORDS.ahead(AHEAD.title),
        ahead: "task-axis",
        clash: true,
      },
    ]);
  });

  it("stays out when it also clashes in a file the project does not mark generated", async () => {
    const at = host();
    marked(at);
    const axis = change(at, {
      ...AHEAD,
      files: { ...AHEAD.files, "src/report.ts": "export const rows = ['date', 'axis'];\n" },
    });
    const legend = change(at, {
      ...LATER,
      files: { ...LATER.files, "src/report.ts": "export const rows = ['date', 'legend'];\n" },
    });

    const result = await combine({
      repoDir: at.home,
      defaultBranch: "main",
      changes: [axis, legend],
      at: AT,
      regenerates: true,
    });

    expect(result.members.map((member) => member.taskId)).toEqual(["task-axis"]);
    expect(result.leftOut.map((entry) => entry.reason)).toEqual([
      LEFT_OUT_WORDS.ahead(AHEAD.title),
    ]);
  });

  it("stays out when its own version no longer marks the file generated", async () => {
    const at = host();
    marked(at);
    const axis = change(at, AHEAD);
    const legend = change(at, {
      ...LATER,
      files: { ...LATER.files, ".gitattributes": "# nothing is generated\n" },
    });

    const result = await combine({
      repoDir: at.home,
      defaultBranch: "main",
      changes: [axis, legend],
      at: AT,
      regenerates: true,
    });

    expect(result.members.map((member) => member.taskId)).toEqual(["task-axis"]);
    expect(result.leftOut.map((entry) => entry.change.taskId)).toEqual(["task-legend"]);
  });

  it("stays out when it deletes a marked file the batch changed", async () => {
    const at = host();
    marked(at);
    const axis = change(at, AHEAD);
    run(at.work, "checkout", "--quiet", "-B", "fm/task-legend", "origin/main");
    run(at.work, "rm", "--quiet", GENERATED);
    write(at.work, "src/legend.ts", "export const legend = true;\n");
    run(at.work, "add", "-A");
    run(at.work, "commit", "-m", "wip: task-legend");
    run(at.work, "push", "--force", "origin", "HEAD:refs/heads/fm/task-legend");
    const legend: BatchChange = {
      taskId: "task-legend",
      branch: "fm/task-legend",
      head: run(at.work, "rev-parse", "HEAD"),
      title: LATER.title,
      body: "",
      at: 2_000,
    };

    const result = await combine({
      repoDir: at.home,
      defaultBranch: "main",
      changes: [axis, legend],
      at: AT,
      regenerates: true,
    });

    expect(result.members.map((member) => member.taskId)).toEqual(["task-axis"]);
    expect(result.leftOut.map((entry) => entry.change.taskId)).toEqual(["task-legend"]);
  });

  it("is left out as changing nothing when its only work was the marked file", async () => {
    const at = host();
    marked(at);
    const axis = change(at, AHEAD);
    const legend = change(at, { ...LATER, files: { [GENERATED]: card("legend", "bottom") } });

    const result = await combine({
      repoDir: at.home,
      defaultBranch: "main",
      changes: [axis, legend],
      at: AT,
      regenerates: true,
    });

    expect(result.leftOut).toEqual([{ change: legend, reason: LEFT_OUT_WORDS.nothing }]);
  });
});

describe("a held batch's fix whose batch was combined again (INF-10603)", () => {
  // INF-10603: a batch held, one change went back, and the fix built on the held version
  // regenerated the card file that change had written; on the version combined without it the
  // fix clashed only in that generated file and was left out.
  const BATCH = "infinitary-batch/5e1d";

  it("goes in on the recombined version with that version's copy of the generated file", async () => {
    const at = host();
    marked(at);
    const axis = change(at, {
      taskId: "task-axis",
      title: "feat(chart): label the axis",
      files: { "src/axis.ts": "export const axis = 'x';\n", [GENERATED]: card("axis", "bottom") },
      approvedAt: 1_000,
    });
    const legend = change(at, {
      taskId: "task-legend",
      title: "feat(chart): add a legend",
      files: { "src/legend.ts": "export const legend = 1;\n", [GENERATED]: card("top", "legend") },
      approvedAt: 2_000,
    });
    const held = await combine({
      repoDir: at.home,
      defaultBranch: "main",
      changes: [axis, legend],
      at: AT,
    });
    await pushBatch({ repoDir: at.home, branch: BATCH, head: held.head, expected: null });
    const fix: BatchChange = {
      ...change(at, {
        taskId: "task-fix",
        title: "fix(chart): read the legend's size",
        files: {
          "src/size.ts": "export const size = 2;\n",
          [GENERATED]: card("axis", "legend sized"),
        },
        from: `origin/${BATCH}`,
        approvedAt: 3_000,
      }),
      fix: true,
    };
    const recombine = (regenerates?: true) =>
      combine({
        repoDir: at.home,
        defaultBranch: "main",
        changes: [axis, fix],
        fixTasks: new Set(["task-fix"]),
        held: [held.head],
        at: AT + 60_000,
        ...(regenerates ? { regenerates } : {}),
      });

    // The legend went back; the fix still changes a line only the legend's card wrote.
    const before = await recombine();
    expect(before.leftOut).toEqual([
      { change: { ...fix, heldBase: held.head }, reason: LEFT_OUT_WORDS.fixClash(held.head) },
    ]);

    const result = await recombine(true);
    expect(result.leftOut).toEqual([]);
    expect(result.members.map((member) => member.taskId)).toEqual(["task-axis", "task-fix"]);
    expect(result.members[1]).toMatchObject({ heldBase: held.head, generatedKept: [GENERATED] });
    expect(show(at, result.head, GENERATED)).toBe(card("axis", "bottom").trim());
    expect(show(at, result.head, "src/size.ts")).toBe("export const size = 2;");
    expect(run(at.home, "ls-tree", "--name-only", result.head, "src/")).not.toContain("legend");
  });
});

describe("a change rebuilt on the open batch, and the line's try against it (INF-10482)", () => {
  // INF-10482: a change rebuilt on one batch version went into a batch that carried one more
  // change ahead of it, which regenerated the same card file; it clashed only in that file.
  async function rebuiltOnBatch(at: Host) {
    marked(at);
    const axis = change(at, {
      taskId: "task-axis",
      title: "feat(chart): label the axis",
      files: { "src/axis.ts": "export const axis = 'x';\n", [GENERATED]: card("axis", "bottom") },
      approvedAt: 1_000,
    });
    const first = await combine({
      repoDir: at.home,
      defaultBranch: "main",
      changes: [axis],
      at: AT,
    });
    await pushBatch({ repoDir: at.home, branch: "batch-one", head: first.head, expected: null });
    const grid = change(at, {
      taskId: "task-grid",
      title: "feat(chart): draw a grid",
      files: { "src/grid.ts": "export const grid = true;\n", [GENERATED]: card("top", "grid") },
      approvedAt: 1_500,
    });
    const rebuilt: BatchChange = {
      ...change(at, {
        taskId: "task-legend",
        title: "feat(chart): add a legend",
        files: {
          "src/legend.ts": "export const legend = true;\n",
          [GENERATED]: card("axis", "legend"),
        },
        from: "origin/batch-one",
        approvedAt: 2_000,
      }),
      onBatch: { head: first.head, members: [{ taskId: axis.taskId, head: axis.head }] },
    };
    return { axis, grid, rebuilt };
  }

  it("goes in behind the changes ahead with the batch's copy of the generated file", async () => {
    const at = host();
    const { axis, grid, rebuilt } = await rebuiltOnBatch(at);
    const combineAll = (regenerates?: true) =>
      combine({
        repoDir: at.home,
        defaultBranch: "main",
        changes: [axis, grid, rebuilt],
        at: AT + 60_000,
        ...(regenerates ? { regenerates } : {}),
      });

    const before = await combineAll();
    expect(before.leftOut.map((entry) => entry.change.taskId)).toEqual(["task-legend"]);

    const result = await combineAll(true);
    expect(result.leftOut).toEqual([]);
    expect(result.members.at(-1)).toMatchObject({
      taskId: "task-legend",
      generatedKept: [GENERATED],
    });
    expect(show(at, result.head, GENERATED)).toBe(card("axis", "grid").trim());
    expect(show(at, result.head, "src/legend.ts")).toBe("export const legend = true;");
  });

  it("tells no rebuild from the line's try when the clash is only in the generated file", async () => {
    const at = host();
    const { axis, grid, rebuilt } = await rebuiltOnBatch(at);
    const open = await combine({
      repoDir: at.home,
      defaultBranch: "main",
      changes: [axis, grid],
      at: AT + 60_000,
    });
    const tried = (regenerates?: true) =>
      clashesWithBatch({
        repoDir: at.home,
        branch: rebuilt.branch,
        head: rebuilt.head,
        batch: open.head,
        onBatch: rebuilt.onBatch?.head as string,
        ...(regenerates ? { regenerates } : {}),
      });

    expect(await tried()).toBe(true);
    expect(await tried(true)).toBe(false);
  });
});
