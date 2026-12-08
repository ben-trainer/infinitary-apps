import { existsSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@shared/ipc";
import { policyOf } from "@shared/managedPolicy";
import { browserOrders } from "@shared/workBrowsers";
import { expect, it, vi } from "vitest";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { FakePage } from "../../../tests/helpers/taskBrowserStandIn";
import { AXI_KEY_ENV } from "../axi/channel";
import { DeviceOutOfReachError, type WorkDeviceContact } from "../connection/connection";
import { ComputerBrowsers } from "../helper/browsers";
import { SaidPolicies } from "../policy/computerPolicies";
import { PlacedBrowsers } from "./placedBrowsers";
import { PlacedLedger } from "./placedLedger";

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
      log: () => retrying.resolve(),
    });
    disabled = true;
    home.policyChanged("work-computer");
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
      expect(home.legacyRefreshRequired("work-computer", task)).toBeUndefined();
      disabled = false;
      await expect(home.beforeWork("work-computer", task)).resolves.toBeUndefined();
      expect(home.legacyRefreshRequired("work-computer", task)).toBeTypeOf("string");
    } finally {
      home.dispose();
      vi.useRealTimers();
    }
  } finally {
    worker.closeAll();
  }
});

it("holds a new legacy browser grant until a report without discarding the current browserless shell", async () => {
  const task = "website-review";
  const device = "work-computer";
  const said = new SaidPolicies();
  const orders: string[] = [];
  let contact: ((event: WorkDeviceContact) => void) | undefined;
  const home = new PlacedBrowsers({
    devices: {
      version: () => ({ contract: PROTOCOL_VERSION, takesWork: true, changes: ["managed-policy"] }),
      ask: async (_device, channel) => {
        orders.push(channel);
        return channel === "inf:task-browser:facts" ? { facts: [] } : { ok: true };
      },
      onWorkDevice: (listen) => {
        contact = listen;
        return () => {};
      },
    },
    computerDisabled: () => said.of(device)?.effective.disableBrowser,
    browserPolicyReported: () => said.reportedInContact(device),
    activeTasks: () => [task],
    deviceOf: () => device,
    nameOf: () => "Work computer",
    note: () => {},
    onChange: () => {},
    onReturned: () => {},
  });
  const stop = said.subscribe((id) => home.policyChanged(id));
  const restrictive = policyOf([
    {
      kind: "file",
      state: "read",
      location: "/etc/infinitary/managed-policy.json",
      values: { disableBrowser: true, disableRemoteAccess: true },
      unknownKeys: [],
    },
  ]);
  try {
    contact?.({ deviceId: device, contact: "in-reach" });
    const granted = vi.fn();
    const pending = home.beforeWork(device, task, false, true).then(granted);
    await home.beforeWork(device, task, true);
    await home.afterOpen(device, task, true);
    await home.beforeWork(device, task);
    expect(granted).not.toHaveBeenCalled();
    expect(orders).toEqual(["inf:task-browser:facts"]);

    said.heard(device, restrictive);
    await expect(pending).rejects.toThrow("disableBrowser");
    await expect(home.beforeWork(device, task, false, true)).rejects.toThrow("disableBrowser");
    await expect(home.beforeWork(device, task)).resolves.toBeUndefined();
    expect(orders).toEqual(["inf:task-browser:facts"]);
    contact?.({ deviceId: device, contact: "gone" });
    said.disconnected(device);
    expect(said.of(device)).toEqual(restrictive);
    expect(said.reportedInContact(device)).toBe(false);
    contact?.({ deviceId: device, contact: "in-reach" });
    said.heard(device, restrictive);
    expect(said.reportedInContact(device)).toBe(true);
    said.heard(device, policyOf([]));
    await home.beforeWork(device, task, false, true);
    home.openingBrowser(task);
    said.heard(device, restrictive);
    await home.afterOpen(device, task);
    await expect(home.beforeWork(device, task)).rejects.toThrow("disableBrowser");
    expect(orders).toContain("inf:task-browser:close");
  } finally {
    stop();
    home.dispose();
  }
});

it("keeps a possibly revoked legacy key across restart when the close reply is lost", async () => {
  const dir = scratchDir("infinitary-browser-revocation-");
  const device = "work-computer";
  const task = "website-review";
  const cancelled = vi.fn();
  let disabled = true;
  const options = {
    devices: {
      version: () => ({ contract: PROTOCOL_VERSION, takesWork: true, changes: [] }),
      ask: async () => {
        throw new Error("The worker closed the browser, but its reply was lost.");
      },
      onWorkDevice: () => () => {},
    },
    legacyGrant: () => new PlacedLedger(dir),
    cancelSavedHandoffs: cancelled,
    homeDisabled: () => disabled,
    deviceOf: () => device,
    nameOf: () => "Work computer",
    note: () => {},
    onChange: () => {},
    onReturned: () => {},
    log: () => {},
  };
  const before = new PlacedBrowsers(options);
  await before.afterOpen(device, task);
  before.dispose();
  disabled = false;
  const after = new PlacedBrowsers(options);
  try {
    const revocation = after.legacyRefreshRequired(device, task);
    expect(revocation).toBeTypeOf("string");
    if (!revocation) throw new Error("The legacy key was not marked for replacement.");
    expect(cancelled).not.toHaveBeenCalled();
    after.legacyRefreshed(device, task, revocation);
    expect(new PlacedLedger(dir).browserRevocation()).toBeUndefined();
  } finally {
    after.dispose();
  }
});
