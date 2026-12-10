/**
 * The supervisor's own take-back of a first-mate choice (docs/card-threads.md,
 * "Taking back a card"): its CardUndo host asks the first mate's agent first,
 * so a live turn takes the words as a steer, and queues the typed wake only
 * when no turn took them. Drives a real CrewSupervisor through the crew
 * harness, because the branch under test is the host's own wiring.
 */

import type { Card } from "@shared/cards";
import { describe, expect, it } from "vitest";
import { fakeCrewmate, setup } from "../../../tests/helpers/crewHarness";
import { FIRSTMATE_RECIPIENT } from "../storage/inboxStore";

const NOW = 1_700_000_000_000;

/** A first-mate decision card answered on its footer, with its choice row closed. */
function answeredFirstmateCard(h: ReturnType<typeof setup>, id: string): Card {
  const row = h.tasks.create({
    id: `${id}-row`,
    kind: "decision",
    title: "Which reading should the plan use?",
    prompt: "which reading should the plan use",
    repoId: null,
    status: "active",
    activity: "running",
  });
  h.supervisor.cards.put({
    id,
    taskId: row.id,
    title: "Which reading should the plan use?",
    meta: "the first mate",
    body: "<p>The short or the long one.</p>",
    actions: [
      { id: "short", label: "Use the short reading" },
      { id: "long", label: "Use the long reading" },
    ],
    author: "firstmate",
    priority: 1,
    status: "ready",
    createdAt: NOW,
  });
  const card = h.supervisor.cards.get(id);
  if (!card) throw new Error("the card did not go up");
  h.supervisor.cards.resolve(card, "card-short", "short");
  h.tasks.close(row.id, { status: "done", reason: "answered", actor: "captain" });
  // The turn read the choice and ended before the undo.
  const ended = h.inbox.enqueueWake(
    FIRSTMATE_RECIPIENT,
    {
      facts: {
        kind: "card-choice",
        to: "firstmate",
        card: { title: card.title, id: card.id },
        choice: { id: "short", label: "Use the short reading" },
      },
    },
    "supervision",
  );
  if (ended === null) throw new Error("the choice was not queued");
  h.inbox.markDelivered([ended]);
  h.inbox.ack([ended]);
  return card;
}

describe("the supervisor taking back a first-mate choice", () => {
  it("lets a live turn take the words instead of queueing a wake", async () => {
    const h = setup(fakeCrewmate());
    const steered: unknown[] = [];
    const queued: unknown[] = [];
    h.supervisor.setFirstmateHooks({
      notifyOp: (wake) => {
        queued.push(wake);
        return 1;
      },
      retryConverse: () => {},
      takeBackCardChoice: (facts) => {
        steered.push(facts);
        return true;
      },
    });
    const card = answeredFirstmateCard(h, "card-fm-live");

    expect(await h.supervisor.undo.undo(card.id)).toMatchObject({ outcome: "undone" });

    expect(steered).toEqual([
      { kind: "card-choice-undone", card: { id: card.id, title: card.title } },
    ]);
    expect(queued).toEqual([]);
  });

  it("queues the wake on the lane when no turn took the words", async () => {
    const h = setup(fakeCrewmate());
    const queued: { wake: unknown; origin: unknown }[] = [];
    h.supervisor.setFirstmateHooks({
      notifyOp: (wake, origin) => {
        queued.push({ wake, origin });
        return 1;
      },
      retryConverse: () => {},
      takeBackCardChoice: () => false,
    });
    const card = answeredFirstmateCard(h, "card-fm-idle");

    expect(await h.supervisor.undo.undo(card.id)).toMatchObject({ outcome: "undone" });

    expect(queued).toEqual([
      {
        wake: { facts: { kind: "card-choice-undone", card: { id: card.id, title: card.title } } },
        origin: "supervision",
      },
    ]);
  });
});
