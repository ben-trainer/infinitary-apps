import { expect, it, vi } from "vitest";
import { deferred } from "../../../tests/helpers/deferred";
import { model, placedWorldHooks, world } from "../../../tests/helpers/placedWorld";
import { PlacedBrowsers } from "./placedBrowsers";

placedWorldHooks({ now: Date.now, reset: () => {} });

it("the enterprise controls plan acknowledges browser policy before the placed session opens", async () => {
  let browsers: PlacedBrowsers | undefined;
  const at = await world(undefined, { browsers: () => browsers });
  const devices = at.home().devices;
  const received = deferred<void>();
  const applied = deferred<void>();
  const trace: string[] = [];
  const ask = devices.ask.bind(devices);
  const orders = vi.spyOn(devices, "ask").mockImplementation(async (id, channel, args, signal) => {
    if (channel === "inf:session:open") trace.push("open dispatched");
    if (channel !== "inf:task-browser:policy") return ask(id, channel, args, signal);
    trace.push("policy dispatched");
    expect(args).toEqual([{ disabled: true }]);
    received.resolve();
    await applied.promise;
    const result = await ask(id, channel, args, signal);
    trace.push("policy acknowledged");
    return result;
  });
  browsers = new PlacedBrowsers({
    devices: {
      version: (id) => devices.version(id),
      ask: (id, channel, args) => devices.ask(id, channel, args),
      onWorkDevice: () => () => {},
    },
    homeDisabled: () => true,
    deviceOf: () => at.deviceId,
    nameOf: () => "Work computer",
    note: () => {},
    onChange: () => {},
    onReturned: () => {},
  });
  model([{ text: "The footer is ready." }]);
  const start = at.start("footer-review");
  try {
    await Promise.race([received.promise, start]);
    expect(trace).toEqual(["policy dispatched"]);
  } finally {
    applied.resolve();
    await start;
    browsers.dispose();
    orders.mockRestore();
  }
  expect(trace.slice(0, 3)).toEqual([
    "policy dispatched",
    "policy acknowledged",
    "open dispatched",
  ]);
}, 10_000);
