import { existsSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@shared/ipc";
import { expect, it, vi } from "vitest";
import { deferred } from "../../../tests/helpers/deferred";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { AXI_KEY_ENV } from "../axi/channel";
import { DeviceOutOfReachError, type WorkDeviceContact } from "../connection/connection";
import { ComputerBrowsers } from "../helper/browsers";
import { PlacedBrowsers } from "./placedBrowsers";

it("the enterprise controls plan waits for a worker to apply the home’s policy before sending work", async () => {
  const received = deferred<unknown>();
  const applied = deferred<{ ok: true }>();
  let updated = true;
  let homeDisabled = true;
  const home = new PlacedBrowsers({
    devices: {
      version: () => ({
        contract: PROTOCOL_VERSION,
        takesWork: true,
        changes: updated ? ["task-browser-policy"] : [],
      }),
      ask: async (_device, channel, args) => {
        received.resolve([channel, args]);
        return applied.promise;
      },
      onWorkDevice: () => () => {},
    },
    homeDisabled: () => homeDisabled,
    deviceOf: () => "work-computer",
    nameOf: () => "Work computer",
    note: () => {},
    onChange: () => {},
    onReturned: () => {},
  });
  const sendWork = vi.fn();
  const work = home.beforeWork("work-computer").then(sendWork);
  expect(await received.promise).toEqual(["inf:task-browser:policy", [{ disabled: true }]]);
  expect(sendWork).not.toHaveBeenCalled();
  applied.resolve({ ok: true });
  await work;
  expect(sendWork).toHaveBeenCalledOnce();
  updated = false;
  await expect(home.beforeWork("work-computer")).rejects.toThrow("disableBrowser");
  homeDisabled = false;
  await expect(home.beforeWork("work-computer")).resolves.toBeUndefined();
});

it("the enterprise controls plan revokes a legacy shell even when its task has not reported a page", async () => {
  const dir = scratchDir("infinitary-legacy-browser-policy-");
  const worker = await ComputerBrowsers.open({
    host: {
      open: async () => {
        throw new Error("This check opens no page.");
      },
    },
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
    let hear: ((contact: WorkDeviceContact) => void) | undefined;
    const couldNotRevoke = deferred<void>();
    const home = new PlacedBrowsers({
      devices: {
        version: () => ({ contract: PROTOCOL_VERSION, takesWork: true, changes: [] }),
        ask: async (_device, channel, args) => {
          if (!connected) throw new DeviceOutOfReachError();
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
      homeDisabled: () => disabled,
      activeTasks: () => [task],
      computers: () => ["work-computer"],
      deviceOf: () => "work-computer",
      nameOf: () => "Work computer",
      note: () => {},
      onChange: () => {},
      onReturned: () => {},
      log: () => couldNotRevoke.resolve(),
    });
    disabled = true;
    home.policyChanged();
    await couldNotRevoke.promise;
    expect(existsSync(shell.env[AXI_KEY_ENV] ?? "")).toBe(true);
    connected = true;
    hear?.({ deviceId: "work-computer", contact: "in-reach" });
    await revoked.promise;
    expect(existsSync(shell.env[AXI_KEY_ENV] ?? "")).toBe(false);
    expect(orders.slice(0, 2)).toEqual(["inf:task-browser:close", "inf:task-browser:stop"]);

    // The worker’s open request issued a new key after the first revoke.
    const late = worker.grant(task, { browser: true }).shell;
    expect(existsSync(late.env[AXI_KEY_ENV] ?? "")).toBe(true);
    await home.afterOpen("work-computer", task);
    expect(existsSync(late.env[AXI_KEY_ENV] ?? "")).toBe(false);
  } finally {
    worker.closeAll();
  }
});
