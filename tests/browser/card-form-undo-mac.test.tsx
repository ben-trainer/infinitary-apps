import type { CardAction } from "@shared/cards";
import { PLATFORM_ATTRIBUTE } from "@shared/platform";
import { FRAME_BRIDGE_VERSION } from "@shared/plugins/bridge";
import { frameCsp } from "@shared/plugins/containment";
import { buildFrameDocument } from "@shared/plugins/frameDocument";
import { expect, test } from "vitest";
import { commands, userEvent } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { draftStandIn, seededHome, subscribed } from "./freshHome";
import { bodyDrawn, inCardBody, stageAtRest } from "./stack";
import { openSize, openWindow } from "./window";

/**
 * Card form selection undo and redo under the macOS key system (Cmd+Z / Cmd+Shift+Z).
 * Intent: constraint requiring Cmd+Z undo on macOS alongside Ctrl+Z on Linux/Windows,
 * layout-independent KeyZ matching, IME guard, and locked past-card guard.
 */

const TITLE = "Choose the rollout plan";
const ACTIONS: CardAction[] = [{ id: "approve", label: "Approve rollout", default: true }];
const BODY = `
  <fieldset data-inf-options-only>
    <legend>Deployment strategy</legend>
    <label><input type="radio" name="strategy" value="blue-green" required data-inf-recommended> Blue-green swap</label>
    <label><input type="radio" name="strategy" value="rolling" required> Rolling update</label>
  </fieldset>
  <p>
    <label for="region-select">Target region</label>
    <select id="region-select" name="region" required data-inf-options-only>
      <option value="">Choose</option>
      <option value="us-east" data-inf-recommended>US East</option>
      <option value="eu-west">EU West</option>
    </select>
  </p>`;

const readState = (title = TITLE) =>
  inCardBody(title, () => ({
    strategy:
      (document.querySelector('input[name="strategy"]:checked') as HTMLInputElement | null)
        ?.value ?? null,
    region: (document.getElementById("region-select") as HTMLSelectElement).value,
  }));

test("Cmd+Z undoes and Cmd+Shift+Z redoes card form selections on macOS, while Ctrl+Z, IME and locked cards do not", async () => {
  document.documentElement.setAttribute(PLATFORM_ATTRIBUTE, "darwin");
  try {
    const home = subscribed(await seededHome({ title: TITLE, body: BODY, actions: ACTIONS }));
    const drafts = draftStandIn([]);
    const bridge = fakeBridge(home);
    bridge.answer("inf:cards:seen-update", { ok: true });
    bridge.answer("inf:cards:draft", drafts.change);
    await openSize();
    await openWindow(bridge);
    await bodyDrawn(TITLE);
    await stageAtRest();

    await inCardBody(TITLE, () => {
      (
        document.querySelector('input[name="strategy"][value="rolling"]') as HTMLInputElement
      ).click();
      const select = document.getElementById("region-select") as HTMLSelectElement;
      select.value = "eu-west";
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await expect.poll(() => readState()).toEqual({ strategy: "rolling", region: "eu-west" });

    // Plain Ctrl+Z must not undo under macOS keySystem.
    await inCardBody(TITLE, () => {
      const target = document.getElementById("region-select") as HTMLElement;
      target.focus();
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          code: "KeyZ",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(await readState()).toEqual({ strategy: "rolling", region: "eu-west" });

    // IME composition and non-QWERTY Latin keys (QWERTZ Cmd+Y / AZERTY Cmd+W on KeyZ)
    // must not undo under macOS keySystem.
    await inCardBody(TITLE, () => {
      const target = document.getElementById("region-select") as HTMLElement;
      target.focus();
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          code: "KeyZ",
          metaKey: true,
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "y",
          code: "KeyZ",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "w",
          code: "KeyZ",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(await readState()).toEqual({ strategy: "rolling", region: "eu-west" });

    // Cmd+Z undoes region, then non-Latin layout (key "я", code "KeyZ") with Meta undoes strategy.
    await inCardBody(TITLE, () => {
      const target = document.getElementById("region-select") as HTMLElement;
      target.focus();
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          code: "KeyZ",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect.poll(() => readState()).toEqual({ strategy: "rolling", region: "" });

    await inCardBody(TITLE, () => {
      const target = document.getElementById("region-select") as HTMLElement;
      target.focus();
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "я",
          code: "KeyZ",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await expect.poll(() => readState()).toEqual({ strategy: null, region: "" });

    // Cmd+Shift+Z from the card's footer button redoes strategy via card chrome forwarding.
    const approveBtn = Array.from(document.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Approve rollout"),
    ) as HTMLButtonElement | undefined;
    if (!approveBtn) throw new Error("missing Approve rollout button");
    approveBtn.focus();
    await userEvent.keyboard("{Meta>}{Shift>}z{/Shift}{/Meta}");
    await expect.poll(() => readState()).toEqual({ strategy: "rolling", region: "" });

    expect(bridge.unanswered).toEqual([]);
  } finally {
    document.documentElement.removeAttribute(PLATFORM_ATTRIBUTE);
  }
});

test("a locked read-only card ignores undo keys and form-history messages", async () => {
  const frameName = "locked-undo-card";
  const frameDocument = buildFrameDocument({
    csp: frameCsp([]),
    theme: "dark",
    style: "body{font:14px sans-serif;color:#ddd;background:#111}",
    html: BODY,
  });
  const frame = document.createElement("iframe");
  frame.name = frameName;
  frame.setAttribute("sandbox", "allow-scripts");
  frame.style.cssText = "width:600px;height:400px;border:0";
  let ready = false;
  const onMessage = (event: MessageEvent) => {
    if (event.source !== frame.contentWindow) return;
    const data = event.data as { type?: string; document?: unknown };
    if (data.type === "ready") {
      frame.contentWindow?.postMessage(
        {
          fm: FRAME_BRIDGE_VERSION,
          type: "form",
          keySystem: "mac",
          fill: [
            { name: "strategy", values: ["rolling"], labels: ["Rolling update"], changed: true },
            { name: "region", values: ["eu-west"], labels: ["EU West"], changed: true },
          ],
          readOnly: true,
        },
        "*",
      );
      frame.contentWindow?.postMessage(
        { fm: FRAME_BRIDGE_VERSION, type: "initialize", document: data.document },
        "*",
      );
      ready = true;
    }
  };
  addEventListener("message", onMessage);
  try {
    frame.srcdoc = frameDocument;
    document.body.replaceChildren(frame);
    await expect.poll(() => ready).toBe(true);

    const readLocked = () =>
      commands.evaluateInFrame(
        frameName,
        (() => ({
          strategy:
            (document.querySelector('input[name="strategy"]:checked') as HTMLInputElement | null)
              ?.value ?? null,
          region: (document.getElementById("region-select") as HTMLSelectElement).value,
        })).toString(),
      ) as Promise<{ strategy: string | null; region: string }>;

    await expect.poll(readLocked).toEqual({ strategy: "rolling", region: "eu-west" });

    const lockedEventPrevented = (await commands.evaluateInFrame(
      frameName,
      (() => {
        const ev = new KeyboardEvent("keydown", {
          key: "z",
          code: "KeyZ",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        });
        document.body.dispatchEvent(ev);
        return ev.defaultPrevented;
      }).toString(),
    )) as boolean;
    expect(lockedEventPrevented).toBe(false);
    frame.contentWindow?.postMessage(
      { fm: FRAME_BRIDGE_VERSION, type: "form-history", direction: "undo" },
      "*",
    );
    await commands.evaluateInFrame(
      frameName,
      (() => new Promise((done) => requestAnimationFrame(done))).toString(),
    );
    expect(await readLocked()).toEqual({ strategy: "rolling", region: "eu-west" });
  } finally {
    removeEventListener("message", onMessage);
  }
});
