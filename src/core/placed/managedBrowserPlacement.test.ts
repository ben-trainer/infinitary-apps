import { existsSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@shared/ipc";
import { browserOrders } from "@shared/workBrowsers";
import { expect, it, vi } from "vitest";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { FakePage } from "../../../tests/helpers/taskBrowserStandIn";
import { AXI_KEY_ENV } from "../axi/channel";
import { DeviceOutOfReachError, type WorkDeviceContact } from "../connection/connection";
import { ComputerBrowsers } from "../helper/browsers";
import { PlacedBrowsers } from "./placedBrowsers";

it("the enterprise controls plan revokes a legacy shell even when its task has not reported a page", async () => {
  const dir = scratchDir("infinitary-legacy-browser-policy-");
  const worker = await ComputerBrowsers.open({
    host: { open: async (input) => new FakePage(input) },
    spawner: {
      spawn: () => {
        throw new Error("This check starts no program.");
      },
    },
    version: "9.9.9-test",
    binDir: join(dir, "bin"),
    keysDir: join(dir, "keys"),
    evidenceDir: () => dir,
    tell: async () => undefined,
    ask: async () => undefined,
    log: () => {},
  });
  try {
    const task = "website-review";
    const shell = worker.grant(task, { browser: true }).shell;
    expect(existsSync(shell.env[AXI_KEY_ENV] ?? "")).toBe(true);
    const revoked = deferred<void>();
    const orders: string[] = [];
    let disabled = false;
    let connected = false;
    let failedInReach = false;
    let hear: ((contact: WorkDeviceContact) => void) | undefined;
    const couldNotRevoke = deferred<void>();
    const retrying = deferred<void>();
    const cancelled = deferred<void>();
    const onReturned = vi.fn(() => cancelled.resolve());
    const home = new PlacedBrowsers({
      devices: {
        version: () => ({ contract: PROTOCOL_VERSION, takesWork: true, changes: [] }),
        ask: async (_device, channel, args) => {
          if (!connected) throw new DeviceOutOfReachError();
          if (channel === "inf:task-browser:close" && !failedInReach) {
            failedInReach = true;
            throw new Error("The first close acknowledgment was lost.");
          }
          orders.push(channel);
          const result = await worker.answer(channel, args);
          if (channel === "inf:task-browser:stop") revoked.resolve();
          return result;
        },
        onWorkDevice: (listen) => {
          hear = listen;
          return () => {
            hear = undefined;
          };
        },
      },
      computerDisabled: () => disabled,
      activeTasks: () => [task],
      computers: () => ["work-computer"],
      deviceOf: () => "work-computer",
      nameOf: () => "Work computer",
      note: () => {},
      onChange: () => {},
      onReturned,
      log: () => (connected ? retrying : couldNotRevoke).resolve(),
    });
    disabled = true;
    home.policyChanged("work-computer");
    await couldNotRevoke.promise;
    expect(existsSync(shell.env[AXI_KEY_ENV] ?? "")).toBe(true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      connected = true;
      hear?.({ deviceId: "work-computer", contact: "in-reach" });
      await retrying.promise;
      expect(existsSync(shell.env[AXI_KEY_ENV] ?? "")).toBe(true);
      await vi.advanceTimersToNextTimerAsync();
      await revoked.promise;
      expect(existsSync(shell.env[AXI_KEY_ENV] ?? "")).toBe(false);
      expect(
        orders.filter((channel) => channel.endsWith(":close") || channel.endsWith(":stop")),
      ).toEqual(["inf:task-browser:close", "inf:task-browser:stop"]);

      const late = worker.grant(task, { browser: true });
      expect(existsSync(late.shell.env[AXI_KEY_ENV] ?? "")).toBe(true);
      await late.browser?.navigate({ url: "http://localhost:5173/" });
      expect(await worker.answer("inf:task-browser:take", [{ task }])).toEqual({ ok: true });
      const facts = browserOrders["inf:task-browser:facts"].response.parse(
        await worker.answer("inf:task-browser:facts", []),
      ).facts;
      const held = facts.find((entry) => entry.task === task)?.fact;
      expect(held).toMatchObject({ state: "open", control: "captain" });
      if (held?.state !== "open") throw new Error("The worker did not hold its task browser.");
      hear?.({ deviceId: "work-computer", contact: "gone" });
      hear?.({ deviceId: "work-computer", contact: "in-reach" });
      await cancelled.promise;
      expect(existsSync(late.shell.env[AXI_KEY_ENV] ?? "")).toBe(false);
      expect(onReturned).toHaveBeenCalledExactlyOnceWith(
        task,
        expect.objectContaining({
          site: "localhost:5173",
          cancelled: { session: held.session, generation: held.generation },
        }),
      );
      expect(home.legacyRefreshRequired("work-computer", task)).toBe(false);
      disabled = false;
      await expect(home.beforeWork("work-computer", task)).resolves.toBeUndefined();
      expect(home.legacyRefreshRequired("work-computer", task)).toBe(true);
    } finally {
      home.dispose();
      vi.useRealTimers();
    }
  } finally {
    worker.closeAll();
  }
});

it("the enterprise controls plan does not carry a browserless exemption into a browser grant", async () => {
  let workerPolicy: boolean | undefined;
  const orders: string[] = [];
  const home = new PlacedBrowsers({
    devices: {
      version: () => ({ contract: PROTOCOL_VERSION, takesWork: true, changes: ["managed-policy"] }),
      ask: async (_device, channel) => {
        orders.push(channel);
        return { ok: true };
      },
      onWorkDevice: () => () => {},
    },
    computerDisabled: () => workerPolicy,
    deviceOf: () => "work-computer",
    nameOf: () => "Work computer",
    note: () => {},
    onChange: () => {},
    onReturned: () => {},
  });
  try {
    const task = "website-review";
    await expect(home.beforeWork("work-computer", task)).rejects.toThrow("disableBrowser");
    await home.beforeWork("work-computer", task, true);
    await home.afterOpen("work-computer", task, true);
    await expect(home.beforeWork("work-computer", task)).resolves.toBeUndefined();
    expect(orders).toEqual([]);

    workerPolicy = false;
    await home.beforeWork("work-computer", task, false, true);
    workerPolicy = true;
    await home.afterOpen("work-computer", task);
    await expect(home.beforeWork("work-computer", task)).rejects.toThrow("disableBrowser");
    expect(orders).toEqual(["inf:task-browser:close", "inf:task-browser:stop"]);
  } finally {
    home.dispose();
  }
});
