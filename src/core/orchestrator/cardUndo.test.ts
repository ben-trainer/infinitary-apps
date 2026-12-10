/**
 * Taking back the card the captain just answered (docs/card-threads.md,
 * "Taking back a card"; the captain's words: "I finish a card and I go, got
 * it ... I want to be able to pull that card back up, cancelling its task").
 * Each case answers a real card through `CardService.resolve`, which writes
 * the closing action observation the app writes, then reads what the undo
 * did to the record, the card stack, the drafts and the task rows. The
 * typed guards are read here because a refusal is the one thing a live run
 * can only show one of at a time.
 */

import { ANYTHING_ELSE_ANSWER, type Card, type CardAnswer } from "@shared/cards";
import { describe, expect, it } from "vitest";
import { setup } from "../../../tests/helpers/cardServiceHarness";
import { FIRSTMATE_RECIPIENT, InboxStore } from "../storage/inboxStore";
import { CardDrafts } from "./cardDrafts";
import { CardUndo } from "./cardUndo";

const NOW = 1_700_000_000_000;

function answer(name: string, values: string[], written?: string): CardAnswer {
  return { name, values, changed: true, ...(written === undefined ? {} : { written }) };
}

function harness() {
  let now = NOW;
  const h = setup(undefined, () => now);
  const cards = h.make();
  const drafts = new CardDrafts(h.db, () => {});
  const inbox = new InboxStore(h.db);
  const interrupted: string[] = [];
  const cancelled: string[] = [];
  const live = new Set<string>();
  const woken: { wake: unknown; ref?: string }[] = [];
  const undo = new CardUndo({
    now: () => now,
    cards,
    cardStore: h.cardStore,
    tasks: h.tasks,
    drafts: { seed: (cardId, lifecycle, draft) => drafts.seed(cardId, lifecycle, draft) },
    inbox,
    interrupt: async (taskId) => {
      if (!live.has(taskId)) return false;
      interrupted.push(taskId);
      return true;
    },
    cancel: async (taskId) => {
      cancelled.push(taskId);
    },
    wakeFirstmate: (wake, ref) => {
      woken.push({ wake, ...(ref === undefined ? {} : { ref }) });
    },
  });
  const put = (id: string, actions: Card["actions"], taskId?: string, at = now): Card => {
    now = at;
    cards.hostCards.raiseHostCard({
      id,
      title: "Which checklist should the launch use?",
      meta: "the app",
      body: "<p>The short checklist from last month, or the full one.</p>",
      actions,
      ...(taskId === undefined ? {} : { taskId }),
    });
    const card = cards.get(id);
    if (!card) throw new Error("the card did not go up");
    return card;
  };
  /** The captain's press: the closing action observation the app writes for it. */
  const press = (card: Card, action: string, answers?: CardAnswer[], at = now) => {
    now = at;
    const shown = cards.get(card.id);
    if (!shown) throw new Error("the card came down before it was pressed");
    cards.resolve(shown, `card-${action}`, action, answers);
  };
  return {
    ...h,
    cards,
    drafts,
    inbox,
    undo,
    live,
    woken,
    interrupted,
    cancelled,
    put,
    press,
    at: (moment: number) => {
      now = moment;
    },
  };
}

describe("taking a card back", () => {
  it("puts the answered card back at the top with its picks in the fields, and records the undo beside the evidence", async () => {
    const h = harness();
    const card = h.put("pick-a-checklist", [
      { id: "short", label: "Use the short checklist" },
      { id: "full", label: "Use the full checklist", default: true },
    ]);
    h.press(card, "full", [
      answer("checklist", ["full"], "the full one, but mark the two extra steps"),
      answer(ANYTHING_ELSE_ANSWER, [], "Tell the team which step changed"),
    ]);

    const result = await h.undo.undo(card.id);

    expect(result).toMatchObject({ outcome: "undone", cardId: card.id, stopped: ["nothing"] });
    const back = h.cards.get(card.id);
    expect(back).toBeDefined();
    expect(back?.status).toBe("ready");
    expect(h.cards.snapshot().map((entry) => entry.id)).toContain(card.id);
    // The picks come back as picks, and the words that went with them as the
    // field's own words, never as another pick.
    const draft = h.drafts.read().find((entry) => entry.cardId === card.id);
    expect(draft?.answers.map((entry) => [entry.name, entry.values])).toEqual([
      ["checklist", ["full"]],
    ]);
    expect(draft?.words).toBe("Tell the team which step changed");
    // The undo is its own row: the closing observation stays, marked taken back.
    expect(h.cardStore.undos.undoableClosings(card.id)).toEqual([]);
    expect(await h.undo.undo(card.id)).toEqual({ outcome: "refused", reason: "none" });
  });

  it("stops the turn the answer started, without closing the task", async () => {
    const h = harness();
    const task = h.tasks.create({
      id: "t-running",
      title: "Tidy the launch checklist",
      prompt: "tidy the launch checklist",
      repoId: null,
      status: "active",
      activity: "running",
    });
    const card = h.put(
      "continue-checklist",
      [
        { id: "yes", label: "Keep going" },
        { id: "no", label: "Stop here" },
      ],
      task.id,
    );
    h.press(card, "yes", [answer("continue", ["yes"])]);
    h.live.add(task.id);

    const result = await h.undo.undo(card.id);

    expect(h.interrupted).toEqual([task.id]);
    expect(result).toMatchObject({ outcome: "undone", stopped: ["turn"] });
    expect(h.tasks.get(task.id)?.status).toBe("active");
    expect(h.tasks.get(task.id)?.closedReason).toBeNull();
  });

  it("stops a crewmate whose conversation is live after its own close, with the row no longer running", async () => {
    const h = harness();
    const task = h.tasks.create({
      id: "t-answer",
      title: "Find out why the meter idles",
      prompt: "find out why the meter idles",
      repoId: null,
      status: "active",
      activity: "running",
    });
    const card = h.put(
      "answer-the-meter",
      [
        { id: "fix", label: "Fix the claim query" },
        { id: "leave", label: "Leave it for now" },
      ],
      task.id,
    );
    h.press(card, "fix", [answer("fix", ["fix"])]);
    // The close moved the row off running while its crewmate kept working.
    h.tasks.close(task.id, { status: "done", reason: "answered", actor: "captain" });
    h.live.add(task.id);

    const result = await h.undo.undo(card.id);

    expect(h.interrupted).toEqual([task.id]);
    expect(result).toMatchObject({ outcome: "undone", stopped: ["turn"] });
    // The answer closed its own task: that task runs again, where it stood.
    expect(h.tasks.get(task.id)?.status).toBe("active");
    expect(h.tasks.get(task.id)?.gate).toBeNull();
  });

  it("tells the first mate the choice its own turn already read was taken back, and its decision row waits again", async () => {
    const h = harness();
    const row = h.tasks.create({
      id: "decision-reading",
      kind: "decision",
      title: "Which reading should the plan use?",
      prompt: "which reading should the plan use",
      repoId: null,
      status: "active",
      activity: "running",
    });
    // A first mate's own card: its choice steers the turn that asked it.
    h.cards.put({
      id: "card-fm-reading",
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
    const card = h.cards.get("card-fm-reading");
    if (!card) throw new Error("the card did not go up");
    h.press(card, "long");
    // The first mate's decision row closed on the choice it was waiting for.
    h.tasks.close(row.id, { status: "done", reason: "answered", actor: "captain" });
    // The turn claimed the choice and has not acked it: it may already be acting.
    const claimed = h.inbox.enqueueWake(
      FIRSTMATE_RECIPIENT,
      {
        facts: {
          kind: "card-choice",
          to: "firstmate",
          card: { title: card.title, id: card.id },
          choice: { id: "long", label: "Use the long reading" },
        },
      },
      "supervision",
    );
    if (claimed === null) throw new Error("the choice was not queued");
    h.inbox.markDelivered([claimed]);

    const result = await h.undo.undo(card.id);

    expect(result).toMatchObject({ outcome: "undone" });
    // Its own row waits on the captain again, rather than running unasked.
    expect(h.tasks.get(row.id)?.status).toBe("open");
    expect(h.tasks.get(row.id)?.gate).toEqual({ kind: "captain", ref: card.id });
    expect(h.woken).toHaveLength(1);
    expect(h.woken[0]?.wake).toMatchObject({
      facts: { kind: "card-choice-undone", card: { id: card.id } },
    });
  });

  it("wakes the first mate when its choice already left the lane and its turn may have acted", async () => {
    const h = harness();
    const row = h.tasks.create({
      id: "fm-row-ended",
      kind: "decision",
      title: "Which reading should the checklist use?",
      prompt: "which reading should the checklist use",
      repoId: null,
      status: "active",
      activity: "running",
    });
    h.cards.put({
      id: "card-fm-ended",
      taskId: row.id,
      title: "Which reading should the checklist use?",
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
    const card = h.cards.get("card-fm-ended");
    if (!card) throw new Error("the card did not go up");
    h.press(card, "short");
    h.tasks.close(row.id, { status: "done", reason: "answered", actor: "captain" });
    // The turn read the choice and ended before the undo: nothing is in flight.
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

    const result = await h.undo.undo(card.id);

    expect(result).toMatchObject({ outcome: "undone" });
    expect(h.woken).toHaveLength(1);
    expect(h.woken[0]?.wake).toMatchObject({
      facts: { kind: "card-choice-undone", card: { id: card.id } },
    });
  });

  it("withdraws a first-mate choice still waiting and wakes nothing", async () => {
    const h = harness();
    const row = h.tasks.create({
      id: "fm-row-waiting",
      kind: "decision",
      title: "Which reading should the plan use?",
      prompt: "which reading should the plan use",
      repoId: null,
      status: "active",
      activity: "running",
    });
    h.cards.put({
      id: "card-fm-waiting",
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
    const card = h.cards.get("card-fm-waiting");
    if (!card) throw new Error("the card did not go up");
    h.press(card, "short");
    h.tasks.close(row.id, { status: "done", reason: "answered", actor: "captain" });
    // The choice waits on the lane: no turn has read it, so nothing acted.
    const waiting = h.inbox.enqueueWake(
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
    if (waiting === null) throw new Error("the choice was not queued");

    const result = await h.undo.undo(card.id);

    expect(result).toMatchObject({ outcome: "undone" });
    expect(h.inbox.allFor(FIRSTMATE_RECIPIENT)).toHaveLength(0);
    expect(h.woken).toHaveLength(0);
  });

  it("reopens a host card's operation row waiting on the captain, like a decision row", async () => {
    const h = harness();
    const row = h.tasks.create({
      id: "operation-launch",
      kind: "operation",
      title: "Which launch window should the checklist use?",
      prompt: "which launch window should the checklist use",
      repoId: null,
      status: "active",
      activity: "running",
      gate: { kind: "captain", ref: "card-host-launch" },
    });
    const card = h.put(
      "card-host-launch",
      [
        { id: "morning", label: "Tomorrow morning" },
        { id: "evening", label: "Tomorrow evening" },
      ],
      row.id,
    );
    h.press(card, "evening");
    h.tasks.close(row.id, { status: "done", reason: "answered", actor: "captain" });

    const result = await h.undo.undo(card.id);

    expect(result).toMatchObject({ outcome: "undone" });
    expect(h.tasks.get(row.id)?.status).toBe("open");
    expect(h.tasks.get(row.id)?.gate).toEqual({ kind: "captain", ref: card.id });
  });

  it("cancels a child task the answer filed and could still undo, and refuses once that child has finished", async () => {
    const h = harness();
    const task = h.tasks.create({
      id: "t-parent",
      title: "Plan the launch",
      prompt: "plan the launch",
      repoId: null,
    });
    const card = h.put(
      "plan-launch",
      [
        { id: "build", label: "Build it" },
        { id: "wait", label: "Wait" },
      ],
      task.id,
    );
    h.press(card, "build", [answer("next", ["build"])]);
    // One part the answer filed has not started; the other is already
    // running on this computer, so it is stopped rather than closed unstarted.
    h.tasks.create({
      id: "t-child",
      title: "Write the launch note",
      prompt: "write the launch note",
      repoId: null,
      parentId: task.id,
      createdAt: NOW + 1_000,
    });
    h.tasks.create({
      id: "t-running-child",
      title: "Read the old notes",
      prompt: "read the old notes",
      repoId: null,
      parentId: task.id,
      createdAt: NOW + 1_000,
      status: "active",
      activity: "running",
    });

    const result = await h.undo.undo(card.id);

    expect(result).toMatchObject({ outcome: "undone", stopped: ["children"] });
    expect(h.cancelled).toEqual(["t-running-child"]);
    expect(h.tasks.get("t-child")?.status).toBe("dropped");

    // A second card whose child has already finished cannot be taken back:
    // its work may have landed somewhere this undo cannot reach.
    const later = h.put(
      "plan-again",
      [
        { id: "build", label: "Build it" },
        { id: "wait", label: "Wait" },
      ],
      task.id,
      NOW + 2_000,
    );
    h.press(later, "build", [answer("next", ["build"])], NOW + 2_000);
    h.tasks.create({
      id: "t-finished",
      title: "Send the launch note",
      prompt: "send the launch note",
      repoId: null,
      parentId: task.id,
      createdAt: NOW + 3_000,
    });
    h.tasks.close("t-finished", { status: "done", reason: "landed", actor: "captain" });
    expect(await h.undo.undo(later.id)).toMatchObject({
      outcome: "refused",
      reason: "child-work",
    });
    expect(h.cards.get(later.id)).toBeUndefined();
  });

  it("refuses a card whose choice carried an effect, naming it", async () => {
    const h = harness();
    const card = h.put("merge-it", [
      { id: "merge", label: "Merge it", effect: { kind: "merge", after: "close" } },
      { id: "wait", label: "Not yet" },
    ]);
    h.press(card, "merge");

    expect(await h.undo.undo(card.id)).toMatchObject({
      outcome: "refused",
      reason: "effect",
      effect: "merge",
    });
    expect(h.cards.get(card.id)).toBeUndefined();
  });

  it("refuses past the minute, and a card whose task has since settled", async () => {
    const h = harness();
    const task = h.tasks.create({
      id: "t-settled",
      title: "Tidy the launch checklist",
      prompt: "tidy the launch checklist",
      repoId: null,
    });
    const card = h.put(
      "tidy-it",
      [
        { id: "yes", label: "Tidy it" },
        { id: "no", label: "Leave it" },
      ],
      task.id,
    );
    h.press(card, "yes", [answer("tidy", ["yes"])]);
    h.tasks.close(task.id, { status: "done", reason: "merged", actor: "captain" });

    expect(await h.undo.undo(card.id)).toMatchObject({
      outcome: "refused",
      reason: "settled",
    });
    expect(h.tasks.get(task.id)?.status).toBe("done");
    expect(h.cards.get(card.id)).toBeUndefined();

    const old = h.put(
      "old-card",
      [
        { id: "yes", label: "Yes" },
        { id: "no", label: "No" },
      ],
      undefined,
      NOW,
    );
    h.press(old, "yes", [answer("yes", ["yes"])]);
    h.at(NOW + 60_001);
    expect(await h.undo.undo(old.id)).toMatchObject({
      outcome: "refused",
      reason: "past-window",
    });
    expect(h.cards.get(old.id)).toBeUndefined();
  });
});
