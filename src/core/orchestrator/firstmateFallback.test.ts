// The captain's ask (INA-8's approved plan): "add a fallback model on the
// firstmate model in infinitary when main model runs out of quota", moved at
// the next idle moment and moved back by itself when the allowance returns.
import * as m from "@shared/i18n/messages.generated";
import { describe, expect, it, vi } from "vitest";
import { notes, setupWithFlagship } from "../../../tests/helpers/firstmateFlagship";
import { type FakeSession, fakeClockEachTest, tick } from "../../../tests/helpers/firstmateHarness";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);
fakeClockEachTest();

const MAIN = { provider: "openai-codex", id: "gpt-5.5" };
const FALLBACK = { provider: "xai", id: "grok-4" };

/** A main account and a fallback account, the seat on the main model, nothing spent yet. */
function seatOnMain() {
  const t = setupWithFlagship({
    accounts: [
      {
        id: "acct_codex",
        providerId: "openai-codex",
        label: "Personal",
        enabled: true,
        connected: true,
      },
      { id: "acct_grok", providerId: "xai", label: "Grok", enabled: true, connected: true },
    ],
    availableModels: [MAIN, FALLBACK],
  });
  t.setHeadroom("acct_codex", 60);
  t.setHeadroom("acct_grok", 80);
  t.settings.setFirstmateModel(MAIN);
  t.settings.setFirstmateFallbackModel(FALLBACK);
  return t;
}

/** The seat attaches on the main model and its first turn ends on an idle seat. */
async function attachOnMain(t: ReturnType<typeof seatOnMain>): Promise<FakeSession> {
  await t.agent.converse("first");
  const seat = t.sessions[0] as FakeSession;
  seat.emitTurnEnd("Hi.");
  seat.resolveNextPrompt();
  await tick();
  return seat;
}

/** A queued wake is the next turn's admission boundary. */
async function queuedWake(t: ReturnType<typeof seatOnMain>): Promise<void> {
  t.agent.notifyOp(
    { facts: { kind: "scheduled", prompt: "check the build", catchUp: false } },
    "scheduled",
  );
  await tick();
}

describe("the first mate's saved fallback (docs/architecture.md §16.8)", () => {
  it("moves at the next idle moment when the main allowance is spent, writes one feed line, and keeps the main picks", async () => {
    const t = seatOnMain();
    await attachOnMain(t);
    expect(t.agent.boundAccount()).toBe("acct_codex");
    expect(t.settings.getFirstmateAccount()).toBe("acct_codex");

    t.setHeadroom("acct_codex", 0);
    await queuedWake(t);
    await tick();

    // The seat answers on the fallback's account and model, with no card.
    expect(t.agent.boundAccount()).toBe("acct_grok");
    expect(t.specs.at(-1)?.model).toEqual(FALLBACK);
    expect(t.specs.at(-1)?.binding.accountId).toBe("acct_grok");
    expect(t.cards().filter((card) => card.id.startsWith("card-fm-"))).toEqual([]);
    expect(notes(t.events)).toContain(
      m.cardFallbackMoved({ provider: "Grok", model: FALLBACK.id }),
    );
    // The main model and account are exactly what the captain saved.
    expect(t.settings.getFirstmateModel()).toEqual(MAIN);
    expect(t.settings.getFirstmateAccount()).toBe("acct_codex");
    expect(t.settings.getFirstmateFallbackModel()).toEqual(FALLBACK);
    expect(t.settings.getFirstmateFallbackActive()).toMatchObject({
      model: FALLBACK,
      from: MAIN,
    });
    // One ledger row records the choice, and the cut-off turn's words are served.
    expect(t.ledger.filter((row) => row.reasons[0] === "seat fell-back")).toHaveLength(1);
    expect(
      (t.sessions[1] as FakeSession).prompts.some((text) => text.includes("check the build")),
    ).toBe(true);
  });

  it("moves back by itself when the main allowance is back, and stays put until it is", async () => {
    const t = seatOnMain();
    await attachOnMain(t);
    t.setHeadroom("acct_codex", 0);
    await queuedWake(t);
    await tick();
    expect(t.agent.boundAccount()).toBe("acct_grok");
    const fallbackSeat = t.sessions[1] as FakeSession;
    fallbackSeat.emitTurnEnd("Done.");
    fallbackSeat.resolveNextPrompt();
    await tick();

    // The main account still reads spent: the seat stays on the fallback.
    t.agent.pokeInbox();
    await tick();
    expect(t.agent.boundAccount()).toBe("acct_grok");
    expect(t.settings.getFirstmateFallbackActive()).not.toBeNull();

    t.setHeadroom("acct_codex", 80);
    t.agent.pokeInbox();
    // The return opens a fresh session on the main model.
    await vi.waitFor(() => expect(t.specs.at(-1)?.model).toEqual(MAIN));

    expect(t.agent.boundAccount()).toBe("acct_codex");
    expect(t.settings.getFirstmateFallbackActive()).toBeNull();
    expect(t.settings.getFirstmateModel()).toEqual(MAIN);
    expect(notes(t.events)).toContain(
      m.cardFallbackReturned({ provider: "Codex", model: MAIN.id }),
    );
  });

  it("does not move when the fallback is spent too, and its pause card names both resets", async () => {
    const t = seatOnMain();
    await attachOnMain(t);
    t.setHeadroom("acct_codex", 0);
    t.setHeadroom("acct_grok", 0);
    await queuedWake(t);
    await tick();

    expect(t.agent.boundAccount()).toBe("acct_codex");
    expect(t.settings.getFirstmateFallbackActive()).toBeNull();
    expect(t.specs.at(-1)?.model).toEqual(MAIN);
    const card = t.cards().find((entry) => entry.id === "card-fm-no-headroom");
    // Both resets are named: the main account's, and the fallback's own.
    expect(card?.body).toContain("(Personal resets Fri)");
    expect(card?.body).toContain(
      m.cardFallbackSpent({ sentence: "Grok has used up its allowance (resets Fri)." }),
    );
  });
});
