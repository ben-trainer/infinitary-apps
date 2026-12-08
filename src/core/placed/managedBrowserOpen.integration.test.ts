import { expect, it, vi } from "vitest";
import { deferred } from "../../../tests/helpers/deferred";
import { model, placedWorldHooks, world } from "../../../tests/helpers/placedWorld";
import type { WorkDeviceContact } from "../connection/connection";
import { PlacedBrowsers } from "./placedBrowsers";

placedWorldHooks({ now: Date.now, reset: () => {} });

it("the enterprise controls plan waits for the latest policy acknowledgement before dispatching work", async () => {
  let browsers: PlacedBrowsers | undefined;
  const at = await world(undefined, { browsers: () => browsers });
  const devices = at.home().devices;
  const waitingForPolicy = deferred<void>();
  const permissiveAck = deferred<void>();
  const retrySent = deferred<void>();
  const strictAck = deferred<void>();
  const trace: string[] = [];
  let disabled = false;
  let strictAttempts = 0;
  let contact: ((event: WorkDeviceContact) => void) | undefined;
  const ask = devices.ask.bind(devices);
  const orders = vi.spyOn(devices, "ask").mockImplementation(async (id, channel, args, signal) => {
    if (channel === "inf:session:open") trace.push("open dispatched");
    if (channel !== "inf:task-browser:policy") return ask(id, channel, args, signal);
    if (JSON.stringify(args) === '[{"disabled":false}]') {
      trace.push("permissive order");
      await permissiveAck.promise;
      const result = await ask(id, channel, args, signal);
      trace.push("permissive acknowledgement");
      return result;
    }
    expect(args).toEqual([{ disabled: true }]);
    if (++strictAttempts === 1) {
      trace.push("strict reply lost");
      await ask(id, channel, args, signal);
      throw new Error("The worker applied its policy, but the acknowledgement was lost.");
    }
    trace.push("strict retry");
    retrySent.resolve();
    await strictAck.promise;
    const result = await ask(id, channel, args, signal);
    trace.push("strict acknowledgement");
    return result;
  });
  browsers = new PlacedBrowsers({
    devices: {
      version: (id) => devices.version(id),
      ask: (id, channel, args) => devices.ask(id, channel, args),
      onWorkDevice: (listen) => {
        contact = listen;
        return () => {};
      },
    },
    homeDisabled: () => disabled,
    computers: () => [at.deviceId],
    deviceOf: () => at.deviceId,
    nameOf: () => "Work computer",
    note: () => {},
    onChange: () => {},
    onReturned: () => {},
    log: () => {},
  });
  const beforeWork = browsers.beforeWork.bind(browsers);
  vi.spyOn(browsers, "beforeWork").mockImplementation((...args) => {
    waitingForPolicy.resolve();
    return beforeWork(...args);
  });
  contact?.({ deviceId: at.deviceId, contact: "in-reach" });
  model([{ text: "The footer is ready." }]);
  const start = at.start("footer-review");
  try {
    await Promise.race([waitingForPolicy.promise, start]);
    expect(trace).toEqual(["permissive order"]);
    disabled = true;
    browsers.policyChanged();
    permissiveAck.resolve();
    await Promise.race([retrySent.promise, start]);
    expect(trace).toEqual([
      "permissive order",
      "permissive acknowledgement",
      "strict reply lost",
      "strict retry",
    ]);
  } finally {
    permissiveAck.resolve();
    strictAck.resolve();
    await start;
    browsers.dispose();
    orders.mockRestore();
  }
  expect(trace).toEqual([
    "permissive order",
    "permissive acknowledgement",
    "strict reply lost",
    "strict retry",
    "strict acknowledgement",
    "open dispatched",
  ]);
}, 10_000);

it("routes a revoked legacy shell through a fresh open before the next prompt", async () => {
  let revoked = false;
  const trace: string[] = [];
  const at = await world(undefined, {
    browsers: () => ({
      heardFact: () => {},
      heardFrame: () => {},
      heardEvent: () => {},
      legacyRefreshRequired: () => (revoked ? "legacy-revocation" : undefined),
      legacyRefreshed: () => {
        trace.push("replacement accepted");
        revoked = false;
      },
    }),
  });
  const task = "footer-review";
  model([{ text: "The footer is ready." }, { text: "The header is ready too." }]);
  await at.start(task);
  const home = at.home();
  await expect.poll(() => home.tasks.get(task)?.activity).toBe("idle");
  const route = home.supervisor.reopenModel.bind(home.supervisor);
  vi.spyOn(home.supervisor, "reopenModel").mockImplementation((...args) => {
    trace.push("routed");
    return route(...args);
  });
  const ask = home.devices.ask.bind(home.devices);
  vi.spyOn(home.devices, "ask").mockImplementation(async (id, channel, args, signal) => {
    if (channel === "inf:session:open") {
      expect(args).toEqual([
        expect.objectContaining({ task, spec: expect.objectContaining({ fresh: true }) }),
      ]);
      trace.push("replacement dispatched");
    }
    if (channel === "inf:session:prompt") trace.push("prompt dispatched");
    return ask(id, channel, args, signal);
  });
  revoked = true;
  await home.supervisor.steer.steerCrewmate(task, "Check the header too.", "captain");
  await expect.poll(() => trace.includes("prompt dispatched"), { timeout: 3000 }).toBe(true);
  expect(trace).toEqual([
    "routed",
    "replacement dispatched",
    "replacement accepted",
    "prompt dispatched",
  ]);
  expect(revoked).toBe(false);
}, 10_000);
