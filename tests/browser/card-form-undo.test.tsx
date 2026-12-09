import type { CardAction } from "@shared/cards";
import { PLATFORM_ATTRIBUTE } from "@shared/platform";
import { FRAME_BRIDGE_VERSION, type FrameAnswer } from "@shared/plugins/bridge";
import { frameCsp } from "@shared/plugins/containment";
import { buildFrameDocument } from "@shared/plugins/frameDocument";
import { expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { draftStandIn, seededHome, subscribed } from "./freshHome";
import { bodyDrawn, inCardBody, inShown, stageAtRest } from "./stack";
import { openSize, openWindow } from "./window";

/**
 * Card form selection undo and redo on Linux/Windows (Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y).
 * Intent: captain ask for Ctrl+Z undo of card form answer selections (radios,
 * checkboxes, selects, check-all, skippable defaults, tradeoff marks) while
 * preserving native text-input undo when editing text fields and ComposerField
 * undo in the card's reply box.
 */

const CARD_ID = "card-form-undo";
const TITLE = "Choose the rollout plan";
const ACTIONS: CardAction[] = [
  { id: "defer", label: "Save for later", variant: "secondary" },
  { id: "approve", label: "Approve rollout", variant: "primary", default: true },
];
const BODY = `
  <fieldset>
    <legend>Deployment strategy</legend>
    <label><input type="radio" name="strategy" value="blue-green" required data-inf-recommended> Blue-green swap</label>
    <label><input type="radio" name="strategy" value="rolling" required> Rolling update</label>
    <label><input type="radio" name="strategy" value="canary" required> Canary 10%</label>
    <label><input type="radio" name="strategy" value="other" required data-inf-write-in> Something else</label>
    <table data-inf-tradeoff>
      <tr><td></td><th>Safety</th><th>Speed</th></tr>
      <tr data-inf-option="blue-green"><td>Blue-green</td><td data-inf-level="high">instant rollback</td><td data-inf-level="medium">double capacity</td></tr>
      <tr data-inf-option="rolling"><td>Rolling</td><td data-inf-level="medium">steady</td><td data-inf-level="high">no extra nodes</td></tr>
      <tr data-inf-option="canary"><td>Canary</td><td data-inf-level="high">small blast</td><td data-inf-level="low">two phases</td></tr>
    </table>
  </fieldset>
  <fieldset data-inf-options-only>
    <legend>Pre-flight checks</legend>
    <label><input type="checkbox" name="checks" value="smoke" data-inf-recommended> Run smoke tests</label>
    <label><input type="checkbox" name="checks" value="notify"> Notify release channel</label>
    <label><input type="checkbox" name="checks" value="warm"> Warm edge cache</label>
  </fieldset>
  <fieldset data-inf-options-only>
    <legend>Gap exceptions</legend>
    <label><input id="accept-all" type="checkbox" data-inf-check-all> Accept all gaps</label>
    <label><input type="checkbox" name="gap_a" value="accept"> Gap A</label>
    <label><input type="checkbox" name="gap_b" value="accept"> Gap B</label>
  </fieldset>
  <p>
    <label for="region-select">Target region</label>
    <select id="region-select" name="region" required data-inf-options-only>
      <option value="">Choose</option>
      <option value="us-east" data-inf-recommended>US East</option>
      <option value="eu-west">EU West</option>
      <option value="ap-south">AP South</option>
    </select>
  </p>
  <p>
    <label for="note-input">Release note</label>
    <input id="note-input" type="text" name="note">
  </p>
  <p>
    <label for="details-area">Extra details</label>
    <textarea id="details-area" name="details"></textarea>
  </p>`;

const readFormState = () =>
  inCardBody(TITLE, () => {
    const strategy =
      (document.querySelector('input[name="strategy"]:checked') as HTMLInputElement | null)
        ?.value ?? null;
    const checks = Array.from(
      document.querySelectorAll<HTMLInputElement>('input[name="checks"]:checked'),
    ).map((el) => el.value);
    const smokeRing = Boolean(
      document
        .querySelector('input[name="checks"][value="smoke"]')
        ?.hasAttribute("data-inf-default-ring"),
    );
    const gaps = {
      all: (document.getElementById("accept-all") as HTMLInputElement).checked,
      a: (document.querySelector('input[name="gap_a"]') as HTMLInputElement).checked,
      b: (document.querySelector('input[name="gap_b"]') as HTMLInputElement).checked,
    };
    const region = (document.getElementById("region-select") as HTMLSelectElement).value;
    const note = (document.getElementById("note-input") as HTMLInputElement).value;
    const details = (document.getElementById("details-area") as HTMLTextAreaElement).value;
    const writeIn = document.querySelector<HTMLTextAreaElement>("[data-inf-write-in-field]");
    const canaryMarkPicked = Boolean(
      document
        .querySelector('[data-inf-tradeoff-pick="canary"]')
        ?.hasAttribute("data-inf-tradeoff-picked"),
    );
    return {
      strategy,
      checks,
      smokeRing,
      gaps,
      region,
      note,
      details,
      writeInShown: Boolean(writeIn && !writeIn.hidden),
      writeInValue: writeIn?.value ?? "",
      canaryMarkPicked,
    };
  });

const pressInBody = (
  selector: string,
  init: { key: string; code: string; ctrlKey?: boolean; shiftKey?: boolean; metaKey?: boolean },
) =>
  inCardBody(
    TITLE,
    ([sel, eventInit]) => {
      const target = document.querySelector<HTMLElement>(sel);
      if (!target) throw new Error(`missing target ${sel}`);
      target.focus();
      target.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...eventInit }),
      );
    },
    [selector, init] as const,
  );

const ctrlZ = (selector = "#region-select") =>
  pressInBody(selector, { key: "z", code: "KeyZ", ctrlKey: true });
const ctrlShiftZ = (selector = "#region-select") =>
  pressInBody(selector, { key: "Z", code: "KeyZ", ctrlKey: true, shiftKey: true });
const ctrlY = (selector = "#region-select") =>
  pressInBody(selector, { key: "y", code: "KeyY", ctrlKey: true });

test("Ctrl+Z undoes and Ctrl+Shift+Z/Ctrl+Y redoes card form selections while preserving native text undo and reply undo", async () => {
  document.documentElement.setAttribute(PLATFORM_ATTRIBUTE, "linux");
  try {
    const home = subscribed(await seededHome({ title: TITLE, body: BODY, actions: ACTIONS }));
    const seededCard = (
      home["inf:cards:list"] as { id: string; lifecycleId?: string }[] | undefined
    )?.find((item) => item.id === CARD_ID);
    const drafts = draftStandIn(
      seededCard?.lifecycleId
        ? [
            {
              cardId: CARD_ID,
              lifecycle: seededCard.lifecycleId,
              revision: 0,
              answers: [],
              words: "",
              notes: [],
            },
          ]
        : [],
    );
    const bridge = fakeBridge(home);
    bridge.answer("inf:cards:seen-update", { ok: true });
    bridge.answer("inf:cards:draft", drafts.change);
    bridge.answer("inf:window:state", { maximized: false });
    await openSize();
    await openWindow(bridge);
    await bodyDrawn(TITLE);
    await stageAtRest();

    const footerCount = () => inShown("[data-card-questions]")?.textContent?.trim() ?? "";

    // Section 1: Radio, checkbox (with keepDefaults), and select undo/redo chain.
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: null,
        checks: [],
        smokeRing: true,
        region: "",
      });

    await inCardBody(TITLE, () => {
      (
        document.querySelector('input[name="strategy"][value="rolling"]') as HTMLInputElement
      ).click();
      // Clicking the already-checked radio must not record a duplicate step.
      (
        document.querySelector('input[name="strategy"][value="rolling"]') as HTMLInputElement
      ).click();
      (
        document.querySelector('input[name="strategy"][value="canary"]') as HTMLInputElement
      ).click();
      // Ticking a non-default checkbox on a skippable group also checks Default ("smoke") in one step.
      (document.querySelector('input[name="checks"][value="notify"]') as HTMLInputElement).click();
      (document.querySelector('input[name="checks"][value="warm"]') as HTMLInputElement).click();
      const select = document.getElementById("region-select") as HTMLSelectElement;
      select.value = "eu-west";
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: "canary",
        checks: ["smoke", "notify", "warm"],
        smokeRing: false,
        region: "eu-west",
        canaryMarkPicked: true,
      });

    // Step back: select -> warm checkbox -> smoke+notify (restoring Default ring!) -> rolling radio -> unpicked.
    await ctrlZ();
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: "canary",
        checks: ["smoke", "notify", "warm"],
        region: "",
      });

    await ctrlZ();
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: "canary",
        checks: ["smoke", "notify"],
        smokeRing: false,
        region: "",
      });

    await ctrlZ();
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: "canary",
        checks: [],
        smokeRing: true,
        region: "",
      });
    await expect.poll(footerCount).toContain("1 default");

    await ctrlZ();
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: "rolling",
        canaryMarkPicked: false,
      });

    await ctrlZ();
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: null,
      });

    // Empty stack is a safe no-op.
    await ctrlZ();
    expect((await readFormState()).strategy).toBeNull();

    // Redo with Ctrl+Shift+Z and Ctrl+Y.
    await ctrlShiftZ();
    await expect.poll(() => readFormState()).toMatchObject({ strategy: "rolling" });
    await ctrlY();
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: "canary",
        canaryMarkPicked: true,
      });

    // A new selection after undo clears the remaining redo stack.
    await inCardBody(TITLE, () => {
      (
        document.querySelector('input[name="strategy"][value="blue-green"]') as HTMLInputElement
      ).click();
    });
    await expect.poll(() => readFormState()).toMatchObject({ strategy: "blue-green" });
    await ctrlShiftZ();
    expect((await readFormState()).strategy).toBe("blue-green");

    // Section 2: Native text-input undo preserved in text input, textarea, and Something else field.
    const noteEl = inCardBody(TITLE, () => {
      const input = document.getElementById("note-input") as HTMLInputElement;
      input.focus();
      document.execCommand("insertText", false, "Ship after QA");
      return input.value;
    });
    expect(await noteEl).toBe("Ship after QA");

    // Pressing Ctrl+Z inside #note-input must not be prevented by selection undo and must not change strategy.
    const noteEventPrevented = await inCardBody(TITLE, () => {
      const input = document.getElementById("note-input") as HTMLInputElement;
      input.focus();
      const ev = new KeyboardEvent("keydown", {
        key: "z",
        code: "KeyZ",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(noteEventPrevented).toBe(false);
    expect((await readFormState()).strategy).toBe("blue-green");

    // Real Chromium Ctrl+Z inside the focused text input performs native text undo.
    await inCardBody(TITLE, () => {
      (document.getElementById("note-input") as HTMLInputElement).focus();
    });
    await userEvent.keyboard("{Control>}z{/Control}");
    await expect.poll(async () => (await readFormState()).note).toBe("");
    expect((await readFormState()).strategy).toBe("blue-green");

    // Type again into text input and textarea, then undo a selection outside text fields: text stays intact!
    await inCardBody(TITLE, () => {
      const input = document.getElementById("note-input") as HTMLInputElement;
      input.focus();
      document.execCommand("insertText", false, "Keep note");
      const area = document.getElementById("details-area") as HTMLTextAreaElement;
      area.focus();
      document.execCommand("insertText", false, "Keep details");
    });

    // Pick Something else (opens write-in textarea), type in it, confirm Ctrl+Z in write-in stays native.
    await inCardBody(TITLE, () => {
      (document.querySelector('input[name="strategy"][value="other"]') as HTMLInputElement).click();
    });
    await expect.poll(async () => (await readFormState()).writeInShown).toBe(true);
    const writeInPrevented = await inCardBody(TITLE, () => {
      const field = document.querySelector<HTMLTextAreaElement>("[data-inf-write-in-field]");
      if (!field) throw new Error("missing write-in field");
      field.focus();
      document.execCommand("insertText", false, "Custom schedule");
      const ev = new KeyboardEvent("keydown", {
        key: "z",
        code: "KeyZ",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      field.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(writeInPrevented).toBe(false);

    // Move focus out of write-in to a non-text selection control and press Ctrl+Z:
    // reverts Something else -> blue-green, hiding write-in while keeping text fields untouched!
    await ctrlZ();
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: "blue-green",
        writeInShown: false,
        note: "Keep note",
        details: "Keep details",
      });

    // Section 3: data-inf-check-all atomic undo & tradeoff chart mark click undo.
    await inCardBody(TITLE, () => {
      (document.getElementById("accept-all") as HTMLInputElement).click();
    });
    await expect
      .poll(async () => (await readFormState()).gaps)
      .toEqual({
        all: true,
        a: true,
        b: true,
      });
    await ctrlZ();
    await expect
      .poll(async () => (await readFormState()).gaps)
      .toEqual({
        all: false,
        a: false,
        b: false,
      });

    await inCardBody(TITLE, () => {
      document.querySelector<HTMLElement>('[data-inf-tradeoff-pick="canary"]')?.click();
    });
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: "canary",
        canaryMarkPicked: true,
      });

    // Section 4: Live draft sync for another question does not clobber unrelated undo step,
    // and live skipped sync resets a touched optional question back to untouched Default.
    // Wait for local debounced draft sync to flush so DraftSync accepts remote updates for checks.
    await expect
      .poll(() =>
        bridge
          .requests("inf:cards:draft")
          .some(([, req]) =>
            req?.answers?.some(
              (answer) => answer.name === "strategy" && answer.values.includes("canary"),
            ),
          ),
      )
      .toBe(true);
    // Let DraftSync settle the resolved send promise and clear its in-flight set.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const syncedRegion: FrameAnswer = {
      name: "region",
      values: ["ap-south"],
      labels: ["AP South"],
      changed: true,
    };
    bridge.push("inf:cards:draft", drafts.elsewhere(CARD_ID, { answers: [syncedRegion] }));
    await expect.poll(async () => (await readFormState()).region).toBe("ap-south");

    const syncedChecksPicked: FrameAnswer = {
      name: "checks",
      values: ["smoke", "notify"],
      labels: ["Run smoke tests", "Notify release channel"],
      changed: true,
    };
    bridge.push("inf:cards:draft", drafts.elsewhere(CARD_ID, { answers: [syncedChecksPicked] }));
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        checks: ["smoke", "notify"],
        smokeRing: false,
      });

    // Another window undoes the skippable checkbox question back to untouched (skipped: true).
    const syncedChecksUndone: FrameAnswer = {
      name: "checks",
      values: ["smoke"],
      labels: ["Run smoke tests"],
      changed: false,
      skipped: true,
    };
    bridge.push("inf:cards:draft", drafts.elsewhere(CARD_ID, { answers: [syncedChecksUndone] }));
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        checks: [],
        smokeRing: true,
        strategy: "canary",
        region: "ap-south",
      });
    await expect.poll(footerCount).toContain("1 default");

    // Non-QWERTY Latin layouts honor event.key over physical event.code:
    // AZERTY Ctrl+W (code KeyZ) and Dvorak Ctrl+F (code KeyY) must not undo or redo;
    // QWERTZ Ctrl+Z (key "z", code KeyY) undoes, and QWERTZ Ctrl+Y (key "y", code KeyZ) redoes.
    await pressInBody("#region-select", { key: "w", code: "KeyZ", ctrlKey: true });
    await pressInBody("#region-select", { key: "f", code: "KeyY", ctrlKey: true });
    expect((await readFormState()).strategy).toBe("canary");

    await pressInBody("#region-select", { key: "z", code: "KeyY", ctrlKey: true });
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: "blue-green",
        canaryMarkPicked: false,
        region: "ap-south",
      });

    await pressInBody("#region-select", { key: "y", code: "KeyZ", ctrlKey: true });
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: "canary",
        canaryMarkPicked: true,
      });

    // Undoing strategy reverts canary -> blue-green while keeping synced region ("ap-south") intact!
    await ctrlZ();
    await expect
      .poll(() => readFormState())
      .toMatchObject({
        strategy: "blue-green",
        canaryMarkPicked: false,
        region: "ap-south",
      });

    // Section 5: Card chrome (shown surface / cursor host and footer button) forwards Ctrl+Z / Ctrl+Shift+Z,
    // while reply field keeps its own undo.
    const shownEntry = document.querySelector<HTMLElement>('[data-stage-entry="shown"]');
    if (!shownEntry) throw new Error("missing shown card entry");
    shownEntry.focus();
    await userEvent.keyboard("{Control>}{Shift>}z{/Shift}{/Control}");
    await expect.poll(() => readFormState()).toMatchObject({ strategy: "canary" });
    expect(document.activeElement).toBe(shownEntry);

    const approveBtn = Array.from(
      inShown("button") ? document.querySelectorAll("button") : [],
    ).find((btn) => btn.textContent?.includes("Approve rollout")) as HTMLButtonElement | undefined;
    if (!approveBtn) throw new Error("missing Approve rollout button");
    approveBtn.focus();
    await userEvent.keyboard("{Control>}z{/Control}");
    await expect.poll(() => readFormState()).toMatchObject({ strategy: "blue-green" });
    expect(document.activeElement).toBe(approveBtn);

    // Reply box ("anything to add?") keeps its own ComposerField undo without touching card selections.
    const replyField = inShown(`[data-card-reply="${CARD_ID}"] textarea`) as HTMLTextAreaElement;
    await userEvent.click(page.elementLocator(replyField));
    await userEvent.keyboard("Hold until Monday");
    await expect.poll(() => replyField.value).toBe("Hold until Monday");
    await userEvent.keyboard("{Control>}z{/Control}");
    await expect.poll(() => replyField.value).toBe("");
    expect((await readFormState()).strategy).toBe("blue-green");

    expect(bridge.unanswered).toEqual([]);
  } finally {
    document.documentElement.removeAttribute(PLATFORM_ATTRIBUTE);
  }
});

async function scriptHash(script: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(script));
  return `sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
}

test("a card body script calling preventDefault on document or window keeps its own Ctrl+Z handler", async () => {
  const frameName = "body-script-undo-guard";
  const bodyScript = `
    window.__bodyUndoCount = 0;
    window.addEventListener("keydown", function (event) {
      if (event.ctrlKey && event.key.toLowerCase() === "z") {
        window.__bodyUndoCount += 1;
        event.preventDefault();
      }
    });
  `;
  const frameDocument = buildFrameDocument({
    csp: frameCsp([await scriptHash(bodyScript)]),
    theme: "dark",
    style: "body{font:14px sans-serif;color:#ddd;background:#111}",
    html: `<fieldset data-inf-options-only>
      <legend>Strategy</legend>
      <label><input type="radio" name="strategy" value="a"> Option A</label>
      <label><input type="radio" name="strategy" value="b"> Option B</label>
    </fieldset>`,
    script: bodyScript,
  });
  const frame = document.createElement("iframe");
  frame.name = frameName;
  frame.setAttribute("sandbox", "allow-scripts");
  frame.style.cssText = "width:600px;height:300px;border:0";
  let ready = false;
  const onMessage = (event: MessageEvent) => {
    if (event.source !== frame.contentWindow) return;
    const data = event.data as { type?: string; document?: unknown };
    if (data.type === "ready") {
      frame.contentWindow?.postMessage(
        { fm: FRAME_BRIDGE_VERSION, type: "form", fill: null, keySystem: "ctrl" },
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

    const readBody = () =>
      commands.evaluateInFrame(
        frameName,
        (() => ({
          strategy:
            (document.querySelector('input[name="strategy"]:checked') as HTMLInputElement | null)
              ?.value ?? null,
          bodyUndoCount: (window as unknown as { __bodyUndoCount?: number }).__bodyUndoCount ?? 0,
        })).toString(),
      ) as Promise<{ strategy: string | null; bodyUndoCount: number }>;

    await commands.evaluateInFrame(
      frameName,
      (() => {
        (document.querySelector('input[name="strategy"][value="b"]') as HTMLInputElement).click();
      }).toString(),
    );
    await expect.poll(readBody).toEqual({ strategy: "b", bodyUndoCount: 0 });

    await commands.evaluateInFrame(
      frameName,
      (() => {
        const target = document.querySelector('input[name="strategy"][value="b"]') as HTMLElement;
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
      }).toString(),
    );
    await expect.poll(readBody).toEqual({ strategy: "b", bodyUndoCount: 1 });
  } finally {
    removeEventListener("message", onMessage);
  }
});
