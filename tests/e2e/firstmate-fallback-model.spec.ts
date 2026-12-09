import { expect, test } from "@playwright/test";
import { firstmatePauseTitle } from "../../src/core/orchestrator/hostCards";
import * as m from "../../src/shared/i18n/messages.generated";
import { scratchDir } from "../helpers/scratchDirs";
import {
  CLAUDE_SEAT_ACCOUNT,
  CLAUDE_SEAT_MODEL,
  CODEX_SEAT_ACCOUNT,
  launchClaudeSeat,
  say,
} from "./claudeSeat";
import { cardBody } from "./frames";
import { leaveSettings } from "./handoverCards";
import { resizeWindow } from "./layout";
import {
  ANSWER_PROMPT_MARKER,
  MOCK_ANSWER_TITLE,
  type MockProviderServer,
  startMockProvider,
} from "./mockProvider";
import { heroShot, regionShot, windowShot } from "./pictures";
import { seedQuotaFixture } from "./quotaFixtures";
import { expandDock, feedLine, restOnWords } from "./rails";
import { shownCard } from "./stack";
import { starterFor } from "./starters";
import { setThemeViaSettings } from "./theme";

/**
 * The first mate's saved fallback (docs/architecture.md §16.8; the
 * captain's ask: "add a fallback model on the firstmate model when main
 * model runs out of quota"). The seat answers on Codex with Claude saved as
 * its fallback: when Codex's seeded allowance is spent the seat moves to
 * Claude at the next idle moment, answers the waiting words there, writes
 * one feed line and raises no card, and moves back by itself once Codex's
 * allowance is back. With no fallback saved, or with both spent, the
 * ordinary spent-allowance pause stands and its card names every reset.
 */

const MAIN = { provider: "openai-codex", id: starterFor("openai-codex", "high") };

/** Resets both accounts' settled reset text, so a card can be read for it. */
const RESET_TEXT = "resets Fri";

/**
 * The seeded allowance reading: Codex and the seat's Claude login, each at
 * `percentRemaining`, with a reset days out so neither reads spent by its
 * clock. Written again with new numbers when a scenario moves a reading.
 */
function readings(dir: string, at: { codex: number; claude: number }, now = Date.now()): string {
  const row = (provider: string, label: string, accountId: string, percentRemaining: number) => ({
    provider,
    label,
    accountId,
    accountLabel: "sailor@example.com",
    status: "ok" as const,
    stale: false,
    windows: [
      {
        id: "weekly",
        label: "week",
        percentRemaining,
        resetText: RESET_TEXT,
        resetsAtMs: now + 48 * 3600_000,
        windowSeconds: 7 * 86_400,
      },
    ],
  });
  return seedQuotaFixture(dir, {
    generatedAt: new Date(now).toISOString(),
    fetchedAt: now,
    providers: [
      row("codex", "Codex", CODEX_SEAT_ACCOUNT, at.codex),
      row("claude", "Claude", CLAUDE_SEAT_ACCOUNT, at.claude),
    ],
  });
}

let launched: Awaited<ReturnType<typeof launchClaudeSeat>> | undefined;
let mock: MockProviderServer | undefined;

test.afterEach(async () => {
  await launched?.close();
  launched = undefined;
  await mock?.close();
  mock = undefined;
});

/** The seat on Codex, with `fallback` saved as its fallback (or none). */
async function seatOnCodex(
  page: Awaited<ReturnType<typeof launchClaudeSeat>>["page"],
  fallback: { provider: string; id: string } | null,
): Promise<void> {
  await page.evaluate((model) => window.infinitary.settings.setFirstmateModel(model), MAIN);
  await expect
    .poll(() => page.evaluate(() => window.infinitary.settings.getFirstmateModel()))
    .toEqual(MAIN);
  await page.evaluate((model) => window.infinitary.settings.setFirstmateFallback(model), fallback);
  await expect
    .poll(() => page.evaluate(() => window.infinitary.settings.getFirstmateFallback()))
    .toMatchObject({ model: fallback });
}

test("Settings → Intelligence saves the fallback under First mate model, and picking the main model clears it", async () => {
  test.setTimeout(3 * 60_000);
  mock = await startMockProvider();
  launched = await launchClaudeSeat({ mockProvider: mock, withCodex: true, gpuBenchmarking: true });
  const { app, page } = launched;
  await resizeWindow(app, page, { width: 1280, height: 900 });
  await seatOnCodex(page, null);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Intelligence", exact: true }).click();
  const board = page.locator("[data-intelligence-board]");
  await board.waitFor({ state: "visible" });
  await page.locator('[data-intelligence-block="fallback-model"]').scrollIntoViewIfNeeded();

  // One row, under First mate model, reading None until it is picked.
  const row = page.locator('[data-setting="firstmate-fallback-model"]');
  await expect(row).toHaveCount(1);
  await expect(row.getByText(m.settingsFallbackModel(), { exact: true })).toBeVisible();
  await expect(row.getByText(m.settingsFallbackModelDescription())).toBeVisible();
  const select = row.getByRole("combobox", { name: m.settingsFallbackModel() });
  await expect(select).toHaveValue("");
  expect(
    await page.evaluate(() => window.infinitary.settings.getFirstmateFallback()),
  ).toMatchObject({ model: null, main: MAIN });

  // Picking Claude saves it, and the row reads it back.
  const claude = `anthropic-claude/${CLAUDE_SEAT_MODEL.id}`;
  await select.selectOption(claude);
  await expect(select).toHaveValue(claude, { timeout: 20_000 });
  expect(
    await page.evaluate(() => window.infinitary.settings.getFirstmateFallback()),
  ).toMatchObject({ model: CLAUDE_SEAT_MODEL, main: MAIN, active: null });

  // The row's picture, and the release note's hero pair, with the fallback showing.
  const block = page.locator('[data-intelligence-block="fallback-model"]');
  await setThemeViaSettings(page, "dark", { close: false });
  await page.getByRole("tab", { name: "Intelligence", exact: true }).click();
  await block.scrollIntoViewIfNeeded();
  await regionShot(block, test.info().outputPath("settings-intelligence-after.png"));
  await heroShot(app, page, {
    region: block,
    anchors: [page.locator('[data-setting="firstmate-model"]')],
    name: "firstmate-fallback-model",
    ready: async () => {
      await page.getByRole("tab", { name: "Intelligence", exact: true }).click();
      await block.scrollIntoViewIfNeeded();
    },
  });

  // Picking the main model as the fallback clears it to None: a move to it
  // would change nothing.
  await select.selectOption(`openai-codex/${MAIN.id}`);
  await expect(select).toHaveValue("", { timeout: 20_000 });
  expect(
    await page.evaluate(() => window.infinitary.settings.getFirstmateFallback()),
  ).toMatchObject({ model: null });

  // A main change that makes the saved fallback the main model clears it too.
  await select.selectOption(claude);
  await expect(select).toHaveValue(claude, { timeout: 20_000 });
  await page.evaluate(
    (model) => window.infinitary.settings.setFirstmateModel(model),
    CLAUDE_SEAT_MODEL,
  );
  await expect(select).toHaveValue("", { timeout: 20_000 });
  expect(
    await page.evaluate(() => window.infinitary.settings.getFirstmateFallback()),
  ).toMatchObject({ model: null, main: CLAUDE_SEAT_MODEL });
});

test("a spent main allowance moves the seat to the saved fallback and back by itself, with one feed line each and no card", async () => {
  test.setTimeout(4 * 60_000);
  const fixture = scratchDir("infinitary-fallback-quota-");
  readings(fixture, { codex: 0, claude: 80 });
  mock = await startMockProvider();
  launched = await launchClaudeSeat({
    mockProvider: mock,
    withCodex: true,
    gpuBenchmarking: true,
    env: { INFINITARY_QUOTA_FIXTURE_DIR: fixture },
  });
  const { page } = launched;
  await seatOnCodex(page, CLAUDE_SEAT_MODEL);
  const codexAccount = await page.evaluate(() => window.infinitary.settings.getFirstmateAccount());
  const words = `plot the tide ${ANSWER_PROMPT_MARKER}`;
  await say(page, words);

  // The words are answered on the fallback, which says it moved and asks nothing.
  const titles = () =>
    page.evaluate(async () => (await window.infinitary.cards.list()).map((card) => card.title));
  await expect.poll(titles, { timeout: 60_000 }).toContain(MOCK_ANSWER_TITLE);
  const movedLine = feedLine(
    page,
    m.cardFallbackMoved({ provider: "Claude", model: CLAUDE_SEAT_MODEL.id }),
  );
  await expect(movedLine).toBeVisible({ timeout: 20_000 });
  expect(await titles()).not.toContain(firstmatePauseTitle("no_headroom", "Codex"));
  expect(
    await page.evaluate(() => window.infinitary.settings.getFirstmateFallback()),
  ).toMatchObject({ model: CLAUDE_SEAT_MODEL, main: MAIN, active: { model: CLAUDE_SEAT_MODEL } });
  // The main picks stay exactly as the captain saved them.
  expect(await page.evaluate(() => window.infinitary.settings.getFirstmateModel())).toEqual(MAIN);
  expect(await page.evaluate(() => window.infinitary.settings.getFirstmateAccount())).toBe(
    codexAccount,
  );
  // The moved line is readable in the feed, not folded into a rail tab: the
  // dock cuts it short, so the picture rests on it and shows the words whole.
  await expandDock(page, "activity");
  // The line helper reads the text cell; the summary rests on its row.
  const movedRow = movedLine.locator("xpath=ancestor::*[@data-feed-row][1]");
  await restOnWords(page, movedRow);
  await expect(
    page.locator("[data-line-summary]:not([aria-hidden]) [data-line-summary-text]"),
  ).toHaveText(m.cardFallbackMoved({ provider: "Claude", model: CLAUDE_SEAT_MODEL.id }));
  await windowShot(page, test.info().outputPath("firstmate-fallback-moved.png"));

  // The Settings row says it answers on the fallback.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Intelligence", exact: true }).click();
  const row = page.locator('[data-setting="firstmate-fallback-model"]');
  await row.scrollIntoViewIfNeeded();
  await expect(
    row.getByText(m.settingsFallbackModelActive({ model: `Claude · ${CLAUDE_SEAT_MODEL.id}` })),
  ).toBeVisible();
  await setThemeViaSettings(page, "dark");
  // The window fades its content while a theme lands; the picture waits it out.
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
  await windowShot(page, test.info().outputPath("firstmate-fallback-active-row.png"));
  // Activity is unmounted while Settings is open, and the feed lines are read there.
  await leaveSettings(page);

  // Codex's allowance is back: one reading later the seat moves home by itself.
  readings(fixture, { codex: 80, claude: 80 });
  await page.evaluate(() => window.infinitary.quota.refresh());
  await expect
    .poll(() => page.evaluate(() => window.infinitary.settings.getFirstmateFallback()), {
      timeout: 90_000,
    })
    .toMatchObject({ model: CLAUDE_SEAT_MODEL, active: null });
  const returnedLine = feedLine(
    page,
    m.cardFallbackReturned({ provider: "Codex", model: MAIN.id }),
  );
  await expect(returnedLine).toBeVisible({ timeout: 20_000 });
  expect(await page.evaluate(() => window.infinitary.settings.getFirstmateModel())).toEqual(MAIN);
  expect(await page.evaluate(() => window.infinitary.settings.getFirstmateAccount())).toBe(
    codexAccount,
  );
  const returnedRow = returnedLine.locator("xpath=ancestor::*[@data-feed-row][1]");
  await restOnWords(page, returnedRow);
  await expect(
    page.locator("[data-line-summary]:not([aria-hidden]) [data-line-summary-text]"),
  ).toHaveText(m.cardFallbackReturned({ provider: "Codex", model: MAIN.id }));
  await windowShot(page, test.info().outputPath("firstmate-fallback-returned.png"));
});

test("with no fallback saved, the spent seat pauses on today's card and does not move", async () => {
  test.setTimeout(3 * 60_000);
  mock = await startMockProvider();
  launched = await launchClaudeSeat({
    mockProvider: mock,
    withCodex: true,
    gpuBenchmarking: true,
    env: {
      INFINITARY_QUOTA_FIXTURE_DIR: readings(scratchDir("infinitary-fallback-quota-"), {
        codex: 0,
        claude: 80,
      }),
    },
  });
  const { page } = launched;
  await seatOnCodex(page, null);
  const words = `sound the channel ${ANSWER_PROMPT_MARKER}`;
  await say(page, words);

  const title = firstmatePauseTitle("no_headroom", "Codex");
  await expect(shownCard(page, title)).toBeVisible({ timeout: 45_000 });
  const titles = () =>
    page.evaluate(async () => (await window.infinitary.cards.list()).map((card) => card.title));
  expect(await titles()).not.toContain(MOCK_ANSWER_TITLE);
  expect(
    await page.evaluate(() => window.infinitary.settings.getFirstmateFallback()),
  ).toMatchObject({ model: null, active: null });
  await windowShot(page, test.info().outputPath("firstmate-fallback-unset-pause.png"));
});

test("with the fallback spent too, the pause card names both resets and nothing moves", async () => {
  test.setTimeout(3 * 60_000);
  mock = await startMockProvider();
  launched = await launchClaudeSeat({
    mockProvider: mock,
    withCodex: true,
    gpuBenchmarking: true,
    env: {
      INFINITARY_QUOTA_FIXTURE_DIR: readings(scratchDir("infinitary-fallback-quota-"), {
        codex: 0,
        claude: 0,
      }),
    },
  });
  const { page } = launched;
  await seatOnCodex(page, CLAUDE_SEAT_MODEL);
  await say(page, `sound the channel ${ANSWER_PROMPT_MARKER}`);

  const title = firstmatePauseTitle("no_headroom", "Codex");
  await expect(shownCard(page, title)).toBeVisible({ timeout: 45_000 });
  const body = cardBody(page, title);
  const text = await body.locator("body").innerText();
  // Both resets are named: the main account's, and the fallback's own sentence.
  expect(text.match(new RegExp(RESET_TEXT, "g"))).toHaveLength(2);
  expect(text).toMatch(/can serve no sooner: .*used up its allowance \(resets Fri\)/);
  expect(
    await page.evaluate(() => window.infinitary.settings.getFirstmateFallback()),
  ).toMatchObject({ model: CLAUDE_SEAT_MODEL, active: null });
  await windowShot(page, test.info().outputPath("firstmate-fallback-both-spent.png"));
});
