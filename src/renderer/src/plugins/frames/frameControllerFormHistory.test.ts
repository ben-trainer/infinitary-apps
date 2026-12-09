import type { HostMessage } from "@shared/plugins/bridge";
import { expect, it, vi } from "vitest";
import { type ReadApi, ReadExecutor } from "../reads/executor";
import { FrameController, type FrameMountSpec } from "./frameController";

const emptyApi: ReadApi = {
  read: vi.fn(async (name: string) => ({ name })),
  onEvent: () => () => {},
  onPush: () => () => {},
};

function formHarness(form: NonNullable<FrameMountSpec["form"]>) {
  const posted: HostMessage[] = [];
  const controller = new FrameController(
    {
      pluginId: "card",
      reads: [],
      actions: ["approve"],
      onAction: vi.fn(),
      form,
    },
    "dark",
    {
      executor: new ReadExecutor(emptyApi),
      fetch: vi.fn(async () => ({
        ok: false as const,
        error: { code: "capability_not_granted" as const, message: "no grant" },
      })),
    },
    { post: (message) => posted.push(message) },
  );
  return { controller, posted };
}

// Intent: card form selection undo sends the window's keySystem at form startup
// and forwards host-initiated undo/redo only to a ready, writable form frame.
it("forwards form keySystem on ready and posts form-history only when writable and ready", () => {
  const { controller, posted } = formHarness({
    fill: () => undefined,
    onAnswers: () => {},
    keySystem: "ctrl",
  });
  expect(controller.formHistory("undo")).toBe(false);
  controller.receive({ fm: 2, type: "ready", document: "doc-1" });
  expect(posted).toContainEqual({
    fm: 2,
    type: "form",
    fill: null,
    keySystem: "ctrl",
  });
  expect(controller.formHistory("undo")).toBe(true);
  expect(controller.formHistory("redo")).toBe(true);
  expect(posted.slice(-2)).toEqual([
    { fm: 2, type: "form-history", direction: "undo" },
    { fm: 2, type: "form-history", direction: "redo" },
  ]);
  controller.dispose();
  expect(controller.formHistory("undo")).toBe(false);

  const readOnly = formHarness({
    fill: () => undefined,
    onAnswers: () => {},
    readOnly: true,
    keySystem: "mac",
  });
  readOnly.controller.receive({ fm: 2, type: "ready", document: "doc-2" });
  expect(readOnly.controller.formHistory("undo")).toBe(false);
  expect(readOnly.posted.some((m) => m.type === "form-history")).toBe(false);
  readOnly.controller.dispose();
});
