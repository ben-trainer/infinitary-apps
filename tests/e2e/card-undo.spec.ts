import { expect, type Page, test } from "@playwright/test";
import { CardStore } from "../../src/core/storage/cardStore";
import { openDatabase } from "../../src/core/storage/db";
import { seedTask } from "../../src/core/tasks/seedTask";
import { TaskService } from "../../src/core/tasks/taskService";
import type { Card } from "../../src/shared/cards";
import * as m from "../../src/shared/i18n/messages.generated";
import { scratchDir } from "../helpers/scratchDirs";
import { cardBody } from "./frames";
import { launchApp } from "./launch";
import { heroShot } from "./pictures";
import { promptInput } from "./prompt";
import { clickInBody, expectNoCard, showCard, shownEntry } from "./stack";
import { pressWindowKey } from "./windowKeys";

/**
 * Taking back the card the captain just answered (docs/card-threads.md,
 * "Taking back a card"; the captain's words: "I finish a card and I go, got
 * it ... I want to be able to pull that card back up"). Each case answers a
 * card through the app's own footer and then asks for it back from the
 * window, so the record, the stack, the drafts and the words under the
 * input are read as the captain meets them.
 */

const TITLE = "Which launch window should the checklist use?";
const UNDO_ROW = "[data-last-turn-undo]";
const NOTICE = "[data-card-undo-notice]";

function seededCard(id: string, taskId: string, effect?: Card["actions"][number]["effect"]): Card {
  return {
    id,
    taskId,
    author: "firstmate",
    meta: "firstmate",
    priority: 20,
    title: TITLE,
    body:
      "<p>The checklist is ready. Pick when the launch goes out.</p>" +
      "<fieldset><legend>When should it launch?</legend>" +
      '<label><input type="radio" name="window" value="morning" required> Tomorrow morning</label>' +
      '<label><input type="radio" name="window" value="evening"> Tomorrow evening</label></fieldset>',
    status: "ready",
    createdAt: Date.now(),
    actions: [
      { id: "hold", label: "Hold", variant: "secondary" },
      {
        id: "launch",
        label: "Launch it",
        variant: "primary",
        default: true,
        ...(effect === undefined ? {} : { effect }),
      },
    ],
  };
}

/** The card in the record before the app starts, as a first mate's card reaches it. */
function seed(userDataDir: string, card: (taskId: string) => Card): void {
  const db = openDatabase(userDataDir);
  try {
    const task = seedTask(new TaskService({ db, strict: true }), {
      id: "undo-launch",
      title: "Prepare the launch checklist",
      status: "queued",
      startPolicy: "on-request",
    });
    new CardStore(db).upsert(card(task.id));
  } finally {
    db.close();
  }
}

const body = (page: Page) => cardBody(page, TITLE);
const undoKey = (app: Awaited<ReturnType<typeof launchApp>>) =>
  pressWindowKey(app.app, "z", ["meta"]);

test("the card the captain just answered comes back on the undo key, with its pick and its round marked", async () => {
  test.setTimeout(180_000);
  const userDataDir = scratchDir("infinitary-card-undo-");
  seed(userDataDir, (taskId) => seededCard("card-fm-undo", taskId));
  const launched = await launchApp({ userDataDir, withMockProvider: true });
  try {
    const { app, page } = launched;
    await showCard(page, TITLE);
    await clickInBody(body(page).getByRole("radio", { name: "Tomorrow evening" }));
    await pressWindowKey(app, "1", ["meta"]);
    await expectNoCard(page, TITLE);

    await test.step("the newest card round offers the control at its bottom left", async () => {
      const control = page.locator(UNDO_ROW);
      await expect(control).toBeVisible();
      await expect(control).toHaveAccessibleName(new RegExp(`^${m.cardUndo()}`));
      // Left-aligned in the round, and inside its bottom-left corner.
      const row = await page.locator("[data-last-turn-pair]").first().boundingBox();
      const at = await control.boundingBox();
      if (!row || !at) throw new Error("the round or its control drew nowhere");
      expect(at.x - row.x).toBeLessThan(4);
      expect(at.y + at.height).toBeGreaterThan(row.y + row.height - 4);
      // The release note's hero pair, from this state (docs/testing.md, "A hero picture").
      await heroShot(app, page, {
        region: page.locator("[data-last-turn]"),
        anchors: [control, promptInput(page)],
        name: "card-undo",
      });
    });

    await test.step("the undo key at the empty main message puts the card back with its pick", async () => {
      await expect(promptInput(page)).toBeFocused();
      await expect(promptInput(page)).toHaveValue("");
      await undoKey(launched);
      await expect(page.locator(NOTICE)).toContainText(m.cardUndoReopened({ title: TITLE }));
      // The card is the shown entry again, and its body redrew with the pick
      // the captain had made, so choosing again starts from that answer.
      await expect(shownEntry(page)).toHaveAttribute("data-stage-entry-id", "card-fm-undo");
      await expect(body(page).getByRole("radio", { name: "Tomorrow evening" })).toBeChecked();
      await expect(shownEntry(page).getByRole("button", { name: "Launch it" })).toBeVisible();
      // The record keeps the closing answer as its own row, and the round
      // reads as taken back in the strip.
      await expect(page.locator("[data-last-turn-reverted]")).toBeVisible();
    });

    await test.step("typing keeps its own undo, and an emptied field then takes the card back", async () => {
      await page.locator(NOTICE).getByRole("button", { name: m.cardUndoDismiss() }).click();
      await expect(page.locator(NOTICE)).toHaveCount(0);
      await pressWindowKey(app, "1", ["meta"]);
      await expectNoCard(page, TITLE);
      const prompt = promptInput(page);
      await prompt.fill("ship it tomorrow morning");
      await pressWindowKey(app, "z", ["meta"]);
      await expect(prompt).toHaveValue("");
      await expect(page.locator(NOTICE)).toHaveCount(0);
      await pressWindowKey(app, "z", ["meta"]);
      await expect(page.locator(NOTICE)).toContainText(m.cardUndoReopened({ title: TITLE }));
    });
  } finally {
    await launched.close();
  }
});

test("a card whose choice carried an effect is refused", async () => {
  test.setTimeout(180_000);
  const userDataDir = scratchDir("infinitary-card-undo-refused-");
  seed(userDataDir, (taskId) =>
    seededCard("card-fm-undo-effect", taskId, { kind: "open", target: "settings" }),
  );
  const launched = await launchApp({ userDataDir, withMockProvider: true });
  try {
    const { app, page } = launched;
    await showCard(page, TITLE);
    await clickInBody(body(page).getByRole("radio", { name: "Tomorrow evening" }));
    await pressWindowKey(app, "1", ["meta"]);
    await expectNoCard(page, TITLE);
    // The choice opened Settings, so the refusal is read from the window's own
    // answer rather than a line under a message box that is not there.
    const refusal = await page.evaluate(() => window.infinitary.cards.undo({}));
    expect(refusal).toMatchObject({ outcome: "refused", reason: "effect" });
    await expectNoCard(page, TITLE);
  } finally {
    await launched.close();
  }
});
