import { TaskBrowsers } from "@core/browser/taskBrowsers";
import type { HostBrowserOpen } from "@core/host";
import { strictestPolicy } from "@shared/managedPolicy";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { FakePage } from "../../../tests/helpers/taskBrowserStandIn";
import { openInEngine } from "./engineChoice";

const site = "http://localhost:5173/";
const disabledWords =
  "Your organization disabled task browsers with the disableBrowser policy. Integrations, files, stops and Secrets remain available where granted. Links the captain clicks and their sign-ins still open in the default browser.";

const engines = ["built-in", "chrome", "edge"] as const;

describe("the enterprise controls plan: neither task computer can loosen disableBrowser", () => {
  it("allows a task page only when both policies allow it, regardless of engine", async () => {
    for (const engine of engines) {
      for (const home of [false, true]) {
        for (const worker of [false, true]) {
          const open = vi.fn(async (input: HostBrowserOpen) => new FakePage(input));
          const browsers = new TaskBrowsers({
            host: {
              open: (input) =>
                openInEngine(input, {
                  installed: engine === "built-in" ? [] : [{ kind: engine, open }],
                  builtIn: open,
                  declined: () => undefined,
                  log: () => undefined,
                }),
            },
            disabled: () =>
              strictestPolicy(
                { disableBrowser: home, disableRemoteAccess: false },
                { disableBrowser: worker, disableRemoteAccess: false },
              ).disableBrowser,
            evidenceDir: () => scratchDir("infinitary-policy-browser-"),
          });
          try {
            const result = await browsers.forTask("task").navigate({ url: site });
            if (home || worker) {
              expect(result).toEqual({ text: disabledWords, refused: "refused" });
              expect(open).not.toHaveBeenCalled();
              expect(browsers.fact("task")).toBeUndefined();
            } else {
              expect(open).toHaveBeenCalledOnce();
              expect(browsers.fact("task")).toMatchObject({ state: "open", url: site });
            }
          } finally {
            browsers.closeAll();
          }
        }
      }
    }
  });

  it("discards an engine launch that straddles a policy change, even if policy is cleared again", async () => {
    const requested = deferred<HostBrowserOpen>();
    const opened = deferred<FakePage>();
    let disabled = false;
    const browsers = new TaskBrowsers({
      host: {
        open: (input) => {
          requested.resolve(input);
          return opened.promise;
        },
      },
      disabled: () => disabled,
      evidenceDir: () => scratchDir("infinitary-policy-browser-"),
    });
    try {
      const navigation = browsers.forTask("task").navigate({ url: site });
      const page = new FakePage(await requested.promise);
      disabled = true;
      browsers.policyChanged();
      disabled = false;
      browsers.policyChanged();
      opened.resolve(page);
      await navigation;
      expect(page.closed).toBe(true);
      expect(page.effects).not.toContain(`load ${site}`);
      expect(browsers.fact("task")).toBeUndefined();
    } finally {
      browsers.closeAll();
    }
  });

  it("closes the held browser, returns control once and refuses a previously granted command", async () => {
    let disabled = false;
    let page: FakePage | undefined;
    const returned = vi.fn();
    const browsers = new TaskBrowsers({
      host: { open: async (input) => (page = new FakePage(input)) },
      disabled: () => disabled,
      evidenceDir: () => scratchDir("infinitary-policy-browser-"),
      onReturned: returned,
    });
    try {
      const command = browsers.forTask("task");
      await command.navigate({ url: site });
      expect(await browsers.takeControl("task")).toEqual({ ok: true });
      disabled = true;
      browsers.policyChanged();
      expect(page?.closed).toBe(true);
      expect(browsers.fact("task")).toBeUndefined();
      expect(browsers.withCaptain("task")).toBe(false);
      expect(returned).toHaveBeenCalledExactlyOnceWith(
        "task",
        expect.objectContaining({ site: "localhost:5173" }),
      );
      expect(await command.pages()).toEqual({ text: disabledWords, refused: "refused" });
    } finally {
      browsers.closeAll();
    }
  });
});
