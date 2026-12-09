import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import { describe, expect, it, onTestFinished } from "vitest";
import type { AgyCommandScenario } from "../../../tests/helpers/agyCommandStandIn";
import type { AgyScenario } from "../../../tests/helpers/agyStandIn";
import { codingSpec } from "../../../tests/helpers/codingSession";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { pickFrom, seededRandom } from "../../../tests/helpers/seededRandom";
import { signInsReport } from "../computers/signInsReport";
import { createAccountStore } from "../models/accountStore";
import type { AuthInteractionBridge } from "../pi/piAuth";
import { ModelSlots } from "../routing/modelSlots";
import type { ThinkingLevel } from "../session/session";
import { openInMemoryDatabase } from "../storage/db";
import { SettingsStore } from "../storage/settingsStore";
import { AntigravityHome, OFFERS_FRESH_MS } from "./antigravityHome";
import type { AntigravityOffers } from "./antigravityModels";
import { createAntigravitySessionFactory } from "./session";

/**
 * Intent: INF-8664's approved plan, part 1 - "check Antigravity's offered
 * models without a conversation", run on its own (the captain's answer:
 * "Both: on its own, plus that menu item"): after the startup sweep, on each
 * catalog pass, and when Settings opens with offers over 10 minutes old. Its
 * acceptance: "with tests/helpers/agyStandIn.ts offering Gemini A, then A
 * and B, the account lists B at start, after a pass and after Settings
 * opens, with no conversation. The stand-in's log shows only initialize,
 * session/new with no tool servers and session/close. Signed-out, silent,
 * exiting, malformed and non-Gemini answers change nothing, and --login
 * never runs." The account store, served lists, vault and backend are the
 * app's own; the program is the scripted stand-in run as a child process
 * (`tests/helpers/agyCommandStandIn.ts`), never a real Google sign-in.
 */

const STAND_IN = join(import.meta.dirname, "../../../tests/helpers/agyCommandStandIn.ts");
const ACCOUNT_ID = "acct_agy_offers";
const A = { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" };
const B = { id: "gemini-4-helium", name: "Gemini 4 Helium" };
const TIER = "Google AI Pro";

type Entry = Record<string, unknown>;

function standIn(acp: AgyScenario) {
  const dir = scratchDir("infinitary-agy-offers-");
  const scenarioPath = join(dir, "scenario.json");
  const logPath = join(dir, "agy-log.jsonl");
  const play = (next: AgyScenario) =>
    writeFileSync(scenarioPath, JSON.stringify({ acp: next } satisfies AgyCommandScenario));
  play(acp);
  writeFileSync(logPath, "");
  const log = (): Entry[] =>
    readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Entry);
  return {
    play,
    log,
    program: () => ({ command: process.execPath, args: [STAND_IN, scenarioPath, logPath] }),
    loginScenario: (login: AgyCommandScenario["login"], next: AgyScenario) =>
      writeFileSync(scenarioPath, JSON.stringify({ acp: next, login })),
  };
}

const methods = (log: Entry[]) =>
  log.flatMap((entry) => (typeof entry.method === "string" ? [entry.method] : []));
const starts = (log: Entry[]) => log.filter((entry) => Array.isArray(entry.args));
const ranLogin = (log: Entry[]) =>
  starts(log).some((entry) => (entry.args as string[]).includes("--login"));

/** This Mac's account store with one saved Antigravity account, and the home that checks its offers. */
async function setUp(
  acp: AgyScenario,
  options: {
    enabled?: boolean;
    program?: "missing";
    checkTimeoutMs?: number;
    /** Called as each catalog read settles, before the store publishes it. */
    onSettled?: (accountId: string) => void;
  } = {},
) {
  const agy = standIn(acp);
  const accountsDir = join(scratchDir("infinitary-agy-offers-vault-"), "accounts");
  mkdirSync(accountsDir, { recursive: true });
  writeFileSync(
    join(accountsDir, "registry.json"),
    JSON.stringify({
      version: 1,
      accounts: [
        {
          id: ACCOUNT_ID,
          providerId: ANTIGRAVITY_PROVIDER_ID,
          kind: "subscription_oauth",
          label: "Personal",
          enabled: options.enabled ?? true,
          createdAt: 3,
        },
      ],
      pins: {},
    }),
  );
  let clock = 1_000_000;
  const logged: string[] = [];
  const home = new AntigravityHome({
    program: options.program === "missing" ? () => undefined : agy.program,
    // Long enough for the stand-in's own start on a loaded Mac.
    checkTimeoutMs: options.checkTimeoutMs ?? 5_000,
    now: () => clock,
    log: (line) => logged.push(line),
    // Opening Settings also reads the allowance; never the installed program's report here.
    readUsage: async () => ({ status: "missing" }),
  });
  const settled: string[] = [];
  const { vault, served } = createAccountStore(
    { accountsDir },
    {
      backends: [home.backend],
      antigravityOffers: home.offers,
      packaged: false,
      claudeConfigDir: () => join(accountsDir, "no-claude"),
      rail: { protectedIds: () => [] },
      onSettled: (account) => {
        settled.push(account.accountId);
        options.onSettled?.(account.accountId);
      },
    },
  );
  home.connect(
    vault,
    { record: () => {} },
    { latest: () => undefined, refresh: async () => undefined },
    (accountId, cutOff) => vault.noteCutOff(accountId, cutOff),
    { served, accountsDir },
  );
  const listed = () =>
    vault
      .availableModelsByAccount()
      .find((row) => row.accountId === ACCOUNT_ID)
      ?.models.map((model) => model.id);
  const folder = join(accountsDir, ANTIGRAVITY_PROVIDER_ID, ACCOUNT_ID);
  // The startup sweep's status read, which lists a connected account's models.
  await vault.status(ACCOUNT_ID);
  return {
    agy,
    home,
    vault,
    listed,
    logged,
    settled,
    folder,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe("Antigravity's background offer check", () => {
  it("lists a newly offered model at start, after a catalog pass and after Settings opens, with no conversation", async () => {
    const app = await setUp({ models: [A], turns: [] });

    // The startup sweep.
    await app.home.checkOffers();
    expect(app.listed()).toEqual([A.id]);

    // The program now offers B too; the catalog pass finds it.
    app.agy.play({ models: [A, B], turns: [] });
    await app.home.checkOffers();
    expect(app.listed()).toEqual([A.id, B.id]);

    // Settings opens within 10 minutes of that check: nothing starts.
    app.agy.play({ models: [B], turns: [] });
    const before = starts(app.agy.log()).length;
    app.tick(OFFERS_FRESH_MS - 1);
    await app.home.opened();
    await app.home.checkOffers({ staleOnly: true });
    expect(starts(app.agy.log())).toHaveLength(before);
    expect(app.listed()).toEqual([A.id, B.id]);

    // Settings opens once the offers are over 10 minutes old: the check runs.
    app.tick(2);
    await app.home.opened();
    await app.home.checkOffers({ staleOnly: true });
    expect(app.listed()).toEqual([B.id]);

    // Each check opened one session with no tool servers, sent no prompt
    // and closed it, in a folder inside the account's own, which it removed;
    // the middle check also moved that session to the model B offered, to
    // read B's own thinking levels. A model's switches are config options,
    // never a conversation.
    const log = app.agy.log();
    expect(methods(log)).toEqual([
      "initialize",
      "session/new",
      "session/close",
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/close",
      "initialize",
      "session/new",
      "session/close",
    ]);
    const switches = log.filter((entry) => entry.method === "session/set_config_option");
    expect(switches).toHaveLength(1);
    const switched = switches[0];
    if (!switched) throw new Error("the check switched no model");
    expect((switched.params as { configId: string; value: string }).value).toBe(B.id);
    expect(methods(log)).not.toContain("session/prompt");
    for (const start of starts(log)) {
      expect(start.args).toEqual(["acp", "--gemini-dir", join(app.folder, "offer-check")]);
    }
    for (const entry of log.filter((e) => e.method === "session/new")) {
      expect(entry.params).toEqual({ cwd: join(app.folder, "offer-check"), mcpServers: [] });
    }
    expect(existsSync(join(app.folder, "offer-check"))).toBe(false);
    expect(app.settled.filter((id) => id === ACCOUNT_ID)).toHaveLength(3);
  });

  it("shows the plan tier the program names on the account's row", async () => {
    const app = await setUp({ models: [A], tier: TIER, turns: [] });
    await app.home.checkOffers();
    const row = (await app.vault.views()).find((view) => view.id === ACCOUNT_ID);
    expect(row?.plan).toBe(TIER);
  });

  it.each([
    ["signed out", { auth: "required", turns: [] }, "signed-out"],
    ["silent", { silent: true, turns: [] }, "timed-out"],
    ["exiting", { exitAt: "session/new", turns: [] }, "stopped"],
    ["malformed", { malformedAt: "session/new", turns: [] }, "other"],
    [
      "offering no Gemini model",
      { models: [{ id: "claude-sonnet", name: "Claude Sonnet" }], turns: [] },
      "no-gemini",
    ],
  ] satisfies [string, AgyScenario, string][])(
    "keeps the offers and tier, records no sign-out and logs once when the program is %s",
    async (_case, answer, why) => {
      const app = await setUp({ models: [A], tier: TIER, turns: [] });
      await app.home.checkOffers();
      expect(app.listed()).toEqual([A.id]);

      app.agy.play({ ...answer, tier: "Another tier" });
      await app.home.checkOffers();
      await app.home.checkOffers();

      expect(app.listed()).toEqual([A.id]);
      expect(app.vault.cutOff(ACCOUNT_ID)).toBeUndefined();
      // Read past the row's cache: the tier saved in the account's folder.
      const health = await app.vault.health(ACCOUNT_ID, { refresh: true });
      expect(health.identity?.plan).toBe(TIER);
      expect(ranLogin(app.agy.log())).toBe(false);
      expect(app.logged).toEqual([
        `${ACCOUNT_ID}: the offer check kept the offers in hand (${why})`,
      ]);
    },
    // The silent case waits out two 5 s checks.
    30_000,
  );

  it("leaves a paused account, a signed-out account and a computer without the program alone", async () => {
    const paused = await setUp({ models: [A], turns: [] }, { enabled: false });
    await paused.home.checkOffers();
    expect(starts(paused.agy.log())).toEqual([]);

    const signedOut = await setUp({ models: [A], turns: [] });
    signedOut.vault.noteCutOff(ACCOUNT_ID, { class: "signed_out" });
    await signedOut.home.checkOffers();
    expect(starts(signedOut.agy.log())).toEqual([]);

    const missing = await setUp({ models: [A], turns: [] }, { program: "missing" });
    await missing.home.checkOffers();
    expect(starts(missing.agy.log())).toEqual([]);
    expect(missing.logged).toEqual([]);
  });

  it("starts no check while the program's sign-in runs, and one check for triggers that overlap", async () => {
    const app = await setUp({ models: [A], turns: [] });
    // A sign-in for another Google account, waiting on Google's page.
    app.agy.loginScenario({ stdout: "", hang: true }, { models: [A], turns: [] });
    const controller = new AbortController();
    const bridge: AuthInteractionBridge = {
      prompt: async () => "",
      notify: () => {},
      openExternal: async () => {},
      signal: controller.signal,
    };
    const login = app.home.backend
      .login({
        providerId: ANTIGRAVITY_PROVIDER_ID,
        accountId: ACCOUNT_ID,
        dir: app.folder,
        type: "oauth",
        another: true,
        bridge,
      })
      .catch(() => {});
    // The stand-in's sign-in never ends on its own, and the run's end sweep
    // stops only programs holding the run's folders, which it does not: a
    // failure or timeout before the abort below would leave it running.
    onTestFinished(async () => {
      controller.abort();
      await login;
    });
    await expect.poll(() => ranLogin(app.agy.log())).toBe(true);
    // The sign-in's own starts: its version question and the program's sign-in.
    const signIn = starts(app.agy.log()).length;
    await app.home.checkOffers();
    expect(starts(app.agy.log())).toHaveLength(signIn);
    controller.abort();
    await login;

    await Promise.all([app.home.checkOffers(), app.home.checkOffers(), app.home.opened()]);
    expect(starts(app.agy.log())).toHaveLength(signIn + 1);
    expect(app.listed()).toEqual([A.id]);
  });

  it("changes an account's offers or tier only when its session opened, and never signs in or sends a prompt", async () => {
    // Formal verification of the plan's rule, over generated programs: from
    // a known list and tier, whatever the program answers, the account's
    // served list or row tier moved only if the program's log shows a
    // session it opened, and no check ran the program's sign-in or sent a
    // prompt. Fixed seed, so a failure replays.
    const next = seededRandom(8664);
    const steps = ["initialize", "session/new", "session/close"] as const;
    const modelLists = [[A], [A, B], [B], [{ id: "gpt-x", name: "GPT X" }], []];
    const tiers = [undefined, TIER, "", "Google AI Ultra"];
    const answers = [
      () => ({}),
      () => ({ authAt: pickFrom(next, steps) }),
      () => ({ exitAt: pickFrom(next, steps) }),
      () => ({ malformedAt: pickFrom(next, steps) }),
      () => ({ auth: "required" as const }),
      () => ({ silent: true as const }),
    ];
    const app = await setUp({ models: [A], tier: TIER, turns: [] }, { checkTimeoutMs: 3_000 });
    await app.home.checkOffers();
    expect(app.listed()).toEqual([A.id]);
    let openedCases = 0;
    let refusedCases = 0;
    for (let index = 0; index < 30; index += 1) {
      const named = pickFrom(next, tiers);
      const acp: AgyScenario = {
        ...pickFrom(next, answers)(),
        models: pickFrom(next, modelLists),
        ...(named !== undefined ? { tier: named } : {}),
        turns: [],
      };
      app.agy.play(acp);
      const listedBefore = app.listed();
      // Read past the row's cache, so a tier written or removed shows at once.
      const tier = async () =>
        (await app.vault.health(ACCOUNT_ID, { refresh: true })).identity?.plan;
      const tierBefore = await tier();
      const logBefore = app.agy.log().length;

      app.tick(OFFERS_FRESH_MS + 1);
      await app.home.checkOffers();

      const log = app.agy.log().slice(logBefore);
      const opened = log.some((entry) => typeof entry.created === "string");
      const tierAfter = await tier();
      const context = JSON.stringify({ index, acp, log });
      if (opened) openedCases += 1;
      else {
        refusedCases += 1;
        expect(app.listed(), context).toEqual(listedBefore);
        expect(tierAfter, context).toBe(tierBefore);
      }
      expect(ranLogin(log), context).toBe(false);
      expect(methods(log), context).not.toContain("session/prompt");
      expect(app.vault.cutOff(ACCOUNT_ID), context).toBeUndefined();
    }
    // The seed reaches both sides of the rule.
    expect(openedCases).toBeGreaterThan(5);
    expect(refusedCases).toBeGreaterThan(5);
    // 30 checks, each starting the stand-in program once, the silent ones waiting
    // out 3 s: a shorter limit cut the stand-in's own start on a loaded Mac.
  }, 120_000);
});

/**
 * INF-8664's approved plan, part 3: Check for new models on an Antigravity
 * account's row runs the offer check now and says "Checked just now" or why
 * it failed.
 */
describe("Check for new models on an Antigravity account", () => {
  it("lists a newly offered model at once, even inside ten minutes of the last check", async () => {
    const app = await setUp({ models: [A], turns: [] });
    await app.home.checkOffers();
    app.agy.play({ models: [A, B], turns: [] });

    expect(await app.home.checkAccount(ACCOUNT_ID)).toBe("checked");
    expect(app.listed()).toEqual([A.id, B.id]);
    // The first check offered one model, so it moved nowhere; the second
    // moved to B to read B's own thinking levels.
    expect(methods(app.agy.log())).toEqual([
      "initialize",
      "session/new",
      "session/close",
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/close",
    ]);
  });

  it.each([
    ["signed out", { auth: "required", turns: [] }, "signed-out"],
    ["silent", { silent: true, turns: [] }, "timed-out"],
    ["exiting", { exitAt: "session/new", turns: [] }, "failed"],
  ] satisfies [string, AgyScenario, string][])(
    "says why when the program is %s, and keeps the offers",
    async (_case, answer, outcome) => {
      const app = await setUp({ models: [A], turns: [] });
      await app.home.checkOffers();
      app.agy.play(answer);

      expect(await app.home.checkAccount(ACCOUNT_ID)).toBe(outcome);
      expect(app.listed()).toEqual([A.id]);
      expect(ranLogin(app.agy.log())).toBe(false);
    },
    15_000,
  );

  it("says the program is missing, and has nothing to check on a paused account", async () => {
    const missing = await setUp({ models: [A], turns: [] }, { program: "missing" });
    expect(await missing.home.checkAccount(ACCOUNT_ID)).toBe("missing");

    const paused = await setUp({ models: [A], turns: [] }, { enabled: false });
    expect(await paused.home.checkAccount(ACCOUNT_ID)).toBe("none");
    expect(starts(paused.agy.log())).toEqual([]);
  });

  it("runs the offer check for its own account, and hands any other account to the model-list read", async () => {
    const app = await setUp({ models: [A], turns: [] });
    await app.home.checkOffers();
    app.agy.play({ models: [A, B], turns: [] });
    const read: string[] = [];
    const modelListRead = async (accountId: string) => {
      read.push(accountId);
      return "checked" as const;
    };

    expect(await app.home.checkModels(ACCOUNT_ID, modelListRead)).toBe("checked");
    expect(app.listed()).toEqual([A.id, B.id]);
    expect(read).toEqual([]);

    expect(await app.home.checkModels("a-claude-account", modelListRead)).toBe("checked");
    expect(read).toEqual(["a-claude-account"]);
    expect(starts(app.agy.log())).toHaveLength(2);
  });

  // INF-9071 part 3: background offer check runs for the active Antigravity
  // account only; inactive rows check only on their own Check for new models.
  it("runs background offer checks for the active account only, while Check for new models checks an inactive row", async () => {
    const agy = standIn({ models: [A], turns: [] });
    const accountsDir = join(scratchDir("infinitary-agy-offers-two-"), "accounts");
    mkdirSync(accountsDir, { recursive: true });
    writeFileSync(
      join(accountsDir, "registry.json"),
      JSON.stringify({
        version: 1,
        accounts: [
          {
            id: "acct_agy_active",
            providerId: ANTIGRAVITY_PROVIDER_ID,
            kind: "subscription_oauth",
            label: "Personal",
            enabled: true,
            createdAt: 3,
          },
          {
            id: "acct_agy_other",
            providerId: ANTIGRAVITY_PROVIDER_ID,
            kind: "subscription_oauth",
            label: "Work",
            enabled: true,
            createdAt: 4,
          },
        ],
        pins: { [ANTIGRAVITY_PROVIDER_ID]: "acct_agy_active" },
        oneActiveMigrated: [ANTIGRAVITY_PROVIDER_ID],
      }),
    );
    const home = new AntigravityHome({
      program: agy.program,
      checkTimeoutMs: 5_000,
      readUsage: async () => ({ status: "missing" }),
    });
    const { vault, served } = createAccountStore(
      { accountsDir },
      {
        backends: [home.backend],
        antigravityOffers: home.offers,
        packaged: false,
        claudeConfigDir: () => join(accountsDir, "no-claude"),
        rail: { protectedIds: () => [] },
      },
    );
    home.connect(
      vault,
      { record: () => {} },
      { latest: () => undefined, refresh: async () => undefined },
      (accountId, cutOff) => vault.noteCutOff(accountId, cutOff),
      { served, accountsDir },
    );

    await home.checkOffers();
    const afterBackground = starts(agy.log());
    expect(afterBackground).toHaveLength(1);
    expect(afterBackground[0]?.args).toEqual([
      "acp",
      "--gemini-dir",
      join(accountsDir, ANTIGRAVITY_PROVIDER_ID, "acct_agy_active", "offer-check"),
    ]);

    // Checking the inactive row explicitly checks that row alone.
    expect(await home.checkAccount("acct_agy_other")).toBe("checked");
    const afterManual = starts(agy.log());
    expect(afterManual).toHaveLength(2);
    expect(afterManual[1]?.args).toEqual([
      "acp",
      "--gemini-dir",
      join(accountsDir, ANTIGRAVITY_PROVIDER_ID, "acct_agy_other", "offer-check"),
    ]);
  });
});

/**
 * Outside issue #997: the Models board offers the thinking levels the
 * program names for each Antigravity model, Extra high where it offers it
 * and the model's own where it offers none, and Auto in a slot shows the
 * level the session sends. The board and the session read the same
 * stand-in answer, so the shown level and the wire value cannot disagree.
 */
describe("the thinking levels the Models board offers each Antigravity model", () => {
  const HYDROGEN = { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" };
  const NEON = { id: "gemini-4-neon", name: "Gemini 4 Neon" };
  const FLASH = { id: "gemini-3-flash", name: "Gemini 3 Flash" };
  /** Each model's own levels; Flash is left out, so its answer lists no thought level. */
  const LEVELS = {
    [HYDROGEN.id]: ["low", "medium", "high", "xhigh"],
    [NEON.id]: ["low", "medium", "high", "xhigh"],
  };

  const offered = (app: Awaited<ReturnType<typeof setUp>>) =>
    app.vault.availableModelsByAccount().find((row) => row.accountId === ACCOUNT_ID)?.models ?? [];

  /** The Models board as the home composes it, over the account store's own rows. */
  function board(app: Awaited<ReturnType<typeof setUp>>) {
    const slots = new ModelSlots({
      settings: new SettingsStore(openInMemoryDatabase()),
      accounts: () =>
        app.vault.availableModelsByAccount().map((row) => ({
          accountId: row.accountId,
          accountLabel: row.accountLabel,
          providerId: row.providerId,
          models: row.models,
        })),
      quotaModels: () => undefined,
    });
    slots.reconcile();
    const view = slots.view();
    const rows = [...view.models, ...view.byName];
    return {
      slots,
      capabilities: (id: string) => rows.find((model) => model.id === id)?.reasoningCapabilities,
      effective: (id: string) => rows.find((model) => model.id === id)?.reasoning?.high?.effective,
    };
  }

  /** A conversation on the scripted program, and the settings it heard once it opened. */
  async function openSession(model: string, thinking: ThinkingLevel) {
    const home = scratchDir("infinitary-agy-board-");
    const scenarioPath = join(home, "scenario.json");
    const logPath = join(home, "agy-log.jsonl");
    writeFileSync(
      scenarioPath,
      JSON.stringify({
        version: "1.5.23",
        models: [HYDROGEN, NEON],
        currentModel: HYDROGEN.id,
        thoughtLevelsByModel: LEVELS,
        turns: [],
      } satisfies AgyScenario),
    );
    writeFileSync(logPath, "");
    const personHome = join(home, "person");
    const cwd = join(home, "project");
    mkdirSync(personHome);
    mkdirSync(cwd);
    const factory = createAntigravitySessionFactory({
      clientVersion: "9.9.9-test",
      cancelGraceMs: 2_000,
      home: personHome,
      launch: () => ({
        command: process.execPath,
        args: [
          join(import.meta.dirname, "../../../tests/helpers/agyStandIn.ts"),
          scenarioPath,
          logPath,
        ],
      }),
    });
    const session = await factory.open(
      codingSpec({
        binding: { backend: "antigravity", accountId: ACCOUNT_ID },
        cwd,
        model: { provider: ANTIGRAVITY_PROVIDER_ID, id: model },
        thinking,
      }),
    );
    const heard = () =>
      readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Entry)
        .filter((entry) => entry.method === "session/set_config_option")
        .map((entry) => {
          const params = entry.params as { configId: string; value: string };
          return `${params.configId}=${params.value}`;
        });
    return { session, heard };
  }

  it("offers Extra high where the program offers it, and the model's own where it offers none", async () => {
    const app = await setUp({
      models: [HYDROGEN, NEON, FLASH],
      currentModel: HYDROGEN.id,
      thoughtLevelsByModel: LEVELS,
      turns: [],
    });
    await app.home.checkOffers();

    const models = offered(app);
    expect(models.map((model) => model.id)).toEqual([HYDROGEN.id, NEON.id, FLASH.id]);
    expect(models.find((model) => model.id === NEON.id)?.reasoningCapabilities).toEqual({
      levels: ["low", "medium", "high", "xhigh"],
    });
    expect(models.find((model) => model.id === FLASH.id)?.reasoningCapabilities).toEqual({
      levels: [],
      fixed: "default",
    });

    const view = board(app);
    expect(view.capabilities(NEON.id)).toEqual({ levels: ["low", "medium", "high", "xhigh"] });
    expect(view.capabilities(HYDROGEN.id)).toEqual({
      levels: ["low", "medium", "high", "xhigh"],
    });
    expect(view.capabilities(FLASH.id)).toEqual({ levels: [], fixed: "default" });
  }, 15_000);

  it("shows Auto at the level the session sends, and saves Extra high", async () => {
    const app = await setUp({
      models: [HYDROGEN, NEON],
      currentModel: HYDROGEN.id,
      thoughtLevelsByModel: LEVELS,
      turns: [],
    });
    await app.home.checkOffers();
    const view = board(app);

    // No saved choice: the Hard slot's own level, as the board shows it and
    // the session sends it, is the Extra high the program offers.
    expect(view.effective(NEON.id)).toEqual({ level: "xhigh" });
    const saved = await openSession(NEON.id, "xhigh");
    await saved.session.dispose();
    await saved.session.closed();
    expect(saved.heard()).toEqual(["model=gemini-4-neon", "thinking=xhigh"]);

    // The picker can represent it: saving Extra high is accepted, and that
    // choice is what a later conversation sends.
    expect(() =>
      view.slots.setReasoning(`${ANTIGRAVITY_PROVIDER_ID}/${NEON.id}`, "high", "xhigh"),
    ).not.toThrow();
    expect(view.slots.view().models.find((model) => model.id === NEON.id)?.reasoning?.high).toEqual(
      { chosen: "xhigh", effective: { level: "xhigh" } },
    );
    const chosen = await openSession(NEON.id, "xhigh");
    await chosen.session.dispose();
    await chosen.session.closed();
    expect(chosen.heard()).toEqual(["model=gemini-4-neon", "thinking=xhigh"]);
  }, 20_000);

  it("sends High when High is chosen, never the Extra high a slot on Auto runs at", async () => {
    const app = await setUp({
      models: [HYDROGEN, NEON],
      currentModel: HYDROGEN.id,
      thoughtLevelsByModel: LEVELS,
      turns: [],
    });
    await app.home.checkOffers();
    expect(board(app).effective(NEON.id)).toEqual({ level: "xhigh" });

    const chosen = await openSession(NEON.id, "high");
    await chosen.session.dispose();
    await chosen.session.closed();
    expect(chosen.heard()).toEqual(["model=gemini-4-neon", "thinking=high"]);
  }, 20_000);

  it("keeps a model unnamed when the program answers a switch without moving to it", async () => {
    const app = await setUp({
      models: [HYDROGEN, NEON],
      currentModel: HYDROGEN.id,
      thoughtLevelsByModel: {
        [HYDROGEN.id]: ["low", "medium"],
        [NEON.id]: ["low", "medium", "high", "xhigh"],
      },
      ignoreModelSets: 99,
      turns: [],
    });
    await app.home.checkOffers();
    const models = offered(app);
    expect(models.find((model) => model.id === HYDROGEN.id)?.reasoningCapabilities).toEqual({
      levels: ["low", "medium"],
    });
    // Its answer named the model it stayed on: Neon's own levels were never
    // heard, so it keeps Low to High instead of taking the other model's.
    expect(models.find((model) => model.id === NEON.id)?.reasoningCapabilities).toEqual({
      levels: ["low", "medium", "high"],
    });
  }, 15_000);

  it("keeps the offers and the levels it heard when the program refuses a model switch", async () => {
    const app = await setUp({
      models: [HYDROGEN, NEON],
      currentModel: HYDROGEN.id,
      thoughtLevelsByModel: LEVELS,
      refuseModelSets: 99,
      turns: [],
    });
    expect(await app.home.checkAccount(ACCOUNT_ID)).toBe("checked");

    // The opening model's levels were in the answer; the refused switch
    // leaves Neon's unnamed, so the board keeps Low to High for it.
    expect(app.listed()).toEqual([HYDROGEN.id, NEON.id]);
    const models = offered(app);
    expect(models.find((model) => model.id === HYDROGEN.id)?.reasoningCapabilities).toEqual({
      levels: ["low", "medium", "high", "xhigh"],
    });
    expect(models.find((model) => model.id === NEON.id)?.reasoningCapabilities).toEqual({
      levels: ["low", "medium", "high"],
    });
    expect(app.logged).toEqual([]);
    expect(methods(app.agy.log())).not.toContain("session/prompt");
    expect(ranLogin(app.agy.log())).toBe(false);
  }, 15_000);

  it("has the program's own levels in hand when the check publishes the account", async () => {
    // What a publisher reads as the check settles is what a work computer
    // reports: the levels must already be recorded when the served list is
    // refreshed, and a later check that changes only levels must refresh too.
    const seen: (string | undefined)[] = [];
    let offers: AntigravityOffers | undefined;
    const app = await setUp(
      {
        models: [HYDROGEN, NEON],
        currentModel: HYDROGEN.id,
        thoughtLevelsByModel: LEVELS,
        turns: [],
      },
      {
        onSettled: (accountId) => seen.push(offers?.levelsOf(NEON.id, accountId)?.join(",")),
      },
    );
    offers = app.home.offers;
    seen.length = 0;
    await app.home.checkOffers();
    expect(seen[0]).toBe("low,medium,high,xhigh");

    // The same offers, one model's levels changed: the check still publishes
    // again, so the account never keeps the list from before the answer.
    const settledBefore = seen.length;
    app.agy.play({
      models: [HYDROGEN, NEON],
      currentModel: HYDROGEN.id,
      thoughtLevelsByModel: { ...LEVELS, [NEON.id]: ["low", "medium", "high"] },
      turns: [],
    });
    expect(await app.home.checkAccount(ACCOUNT_ID)).toBe("checked");
    expect(seen.length).toBeGreaterThan(settledBefore);
    expect(seen.at(-1)).toBe("low,medium,high");
  }, 20_000);

  it("reports each model's levels from a computer that runs work to its home", async () => {
    const app = await setUp({
      models: [HYDROGEN, NEON, FLASH],
      currentModel: HYDROGEN.id,
      thoughtLevelsByModel: LEVELS,
      turns: [],
    });
    await app.home.checkOffers();
    const report = await signInsReport({
      vault: app.vault,
      providers: () => [],
      allowance: () => null,
    });
    const models = report.served?.find((row) => row.accountId === ACCOUNT_ID)?.models ?? [];
    expect(models.find((model) => model.id === NEON.id)?.reasoningCapabilities).toEqual({
      levels: ["low", "medium", "high", "xhigh"],
    });
    expect(models.find((model) => model.id === FLASH.id)?.reasoningCapabilities).toEqual({
      levels: [],
      fixed: "default",
    });
  }, 15_000);
});
