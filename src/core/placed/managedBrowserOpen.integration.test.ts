import { expect, it } from "vitest";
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
  let acknowledged = false;
  browsers = new PlacedBrowsers({
    devices: {
      version: (id) => devices.version(id),
      ask: async (id, channel, args) => {
        if (channel === "inf:task-browser:policy") {
          expect(args).toEqual([{ disabled: true }]);
          received.resolve();
          await applied.promise;
          const reply = await devices.ask(id, channel, args);
          acknowledged = true;
          return reply;
        }
        return devices.ask(id, channel, args);
      },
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
    expect(at.ordered).not.toContain("inf:session:open");
  } finally {
    applied.resolve();
    await start;
    browsers.dispose();
  }
  expect(acknowledged).toBe(true);
  expect(at.ordered).toContain("inf:session:open");
}, 10_000);
