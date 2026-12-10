import type { Card, CardAnswer, ChoiceCarriedRecord } from "@shared/cards";
import { CARD_UNDO_WINDOW_MS, type CardUndoResult } from "@shared/cardUndo";
import { inLanguage } from "@shared/i18n/current";
import { SOURCE_LANGUAGE } from "@shared/i18n/languages";
import * as m from "@shared/i18n/messages.generated";
import type { CardStore, CardUndoRecord } from "../storage/cardStore";
import { FIRSTMATE_RECIPIENT, type InboxStore } from "../storage/inboxStore";
import type { TaskClosedReason, TaskGate, TaskRecord } from "../storage/taskRecords";
import { TaskService } from "../tasks/taskService";
import type { CardDrafts } from "./cardDrafts";
import type { CardService } from "./cardService";
import type { TypedWake } from "./wakes";

/**
 * Taking back a card the captain just answered (docs/card-threads.md,
 * "Taking back a card"): the one owner that finds the closing action Ctrl+Z
 * names, reads the typed facts that make it reversible, stops or withdraws
 * what the answer started, and puts the card back with its last answer in
 * its fields. Every window asks it through `inf:cards:undo`.
 *
 * The undo is a fact beside the evidence: `card_undos` names the closing
 * observation and what was stopped, while `card_observations` stays
 * append-only. Nothing here reads a button's words to decide anything.
 */

/** The parties the undo needs, as the supervisor holds them. */
export type CardUndoHost = {
  now: () => number;
  cards: CardService;
  cardStore: CardStore;
  tasks: TaskService;
  drafts: Pick<CardDrafts, "seed">;
  inbox: Pick<InboxStore, "allFor" | "withdraw">;
  /** Stop the task's running turn without closing it or dropping its worktree; true when one was stopped. */
  interrupt: (taskId: string) => Promise<boolean>;
  /** Cancel a running child task, as Stop does. */
  cancel: (taskId: string) => Promise<unknown>;
  /**
   * Take back a choice on the first mate's own card: a live turn is steered
   * with the words and refused its spawn and file tools, and an idle first
   * mate hears one typed wake on its lane. Answers whether a live turn took
   * the words; false means the wake was queued instead.
   */
  wakeFirstmate: (wake: TypedWake, ref?: string) => void;
};

/** The facts a lane row names a card by, wherever the choice or the close rides. */
function carriesCard(facts: unknown, cardId: string): boolean {
  if (typeof facts !== "object" || facts === null) return false;
  type Facts = {
    kind?: unknown;
    card?: { id?: unknown };
    handoff?: { card?: { id?: unknown } };
    guidance?: unknown;
  };
  let named = facts as Facts;
  // A crewmate's choice with pictures waits wrapped with their copies.
  if (named.kind === "attachments-kept" && typeof named.guidance === "object")
    named = named.guidance as Facts;
  if (
    named.kind !== "card-choice" &&
    named.kind !== "card-closed" &&
    named.kind !== "answer-closed"
  )
    return false;
  return named.card?.id === cardId || named.handoff?.card?.id === cardId;
}

/** Whether a child's work already left this computer, which the undo may not take back. */
function childPushed(child: {
  status: string;
  closedReason: TaskClosedReason | null;
  delivery?: { headSha?: string | null } | null;
}): boolean {
  if (child.status === "done") return true;
  if (child.closedReason === "merged" || child.closedReason === "landed") return true;
  if (child.closedReason === "released") return true;
  return Boolean(child.delivery?.headSha);
}

/**
 * How a closed row comes back, or undefined when its close was not this
 * answer: a decision or operation row whose question is back comes back open
 * and waiting on the captain who answered it, and every other row the answer
 * closed comes back active, running the work it was on.
 */
function reopenTarget(
  task: TaskRecord | undefined,
  cardId: string,
): { to: "open" | "active"; gate: TaskGate | null } | undefined {
  if (!task || !TaskService.isClosed(task)) return undefined;
  const reason: TaskClosedReason | null = task.closedReason;
  const cardRow = task.kind === "decision" || task.kind === "operation";
  const questionBack = reason === "superseded" || reason === "cancelled" || reason === null;
  if (reason !== "answered" && !(cardRow && questionBack)) return undefined;
  return cardRow
    ? { to: "open", gate: { kind: "captain", ref: cardId } }
    : { to: "active", gate: null };
}

export class CardUndo {
  constructor(private readonly host: CardUndoHost) {}

  /**
   * Take back the closing action `cardId` names, or the newest one not yet
   * taken back. Refusals name the typed fact that made it impossible, never
   * a guess from the card's words.
   */
  async undo(cardId?: string): Promise<CardUndoResult> {
    const now = this.host.now();
    const closing = this.host.cardStore.undos.undoableClosings(cardId, 20)[0];
    if (!closing) return { outcome: "refused", reason: "none" };
    const card = this.host.cardStore.get(closing.cardId);
    if (!card) return { outcome: "refused", reason: "unknown" };
    if (this.host.cards.has(card.id)) {
      return { outcome: "refused", reason: "already-open", title: card.title };
    }
    if (now - closing.recordedAt > CARD_UNDO_WINDOW_MS) {
      return { outcome: "refused", reason: "past-window", title: card.title };
    }
    if (closing.payload.effect) {
      return {
        outcome: "refused",
        reason: "effect",
        title: card.title,
        effect: closing.payload.effect.kind,
      };
    }
    const task = card.taskId ? this.host.tasks.get(card.taskId) : undefined;
    const cardTask = task ?? this.host.tasks.capture.cardTaskFor(card.id);
    if (
      cardTask?.delivery?.allowanceOffers?.some((offer) => offer.card === card.id) ||
      cardTask?.delivery?.liveValidation?.permissions.some(
        (permission) => permission.decision?.card === card.id,
      )
    ) {
      return { outcome: "refused", reason: "granted", title: card.title };
    }
    const reopenable = reopenTarget(cardTask, card.id);
    if (cardTask && TaskService.isClosed(cardTask) && !reopenable) {
      return {
        outcome: "refused",
        reason: "settled",
        title: card.title,
        ...(cardTask.key ? { taskKey: cardTask.key } : {}),
      };
    }
    const children = this.childrenOf(cardTask, closing.recordedAt);
    const startedChild = children.find((child) => childPushed(child));
    if (startedChild) {
      return {
        outcome: "refused",
        reason: "child-work",
        title: card.title,
        taskKey: startedChild.key,
      };
    }

    // The lanes that may carry this card's answer, read before anything is
    // interrupted: a row a running turn already holds cannot be withdrawn.
    const recipients = [FIRSTMATE_RECIPIENT, card.taskId].filter(
      (lane): lane is string => typeof lane === "string" && lane.length > 0,
    );
    const waiting = recipients.flatMap((lane) =>
      this.host.inbox.allFor(lane).filter((row) => carriesCard(row.facts, card.id)),
    );
    const withdrawn = this.host.inbox.withdraw(waiting.map((row) => row.id)).length > 0;
    // A choice that closed its own task already moved the row off "running",
    // while its crewmate's conversation is still live and would act on the
    // answer the captain just took back. The host answers whether a turn was
    // really stopped, so the words beside the card never claim one that was not.
    const interrupted = cardTask ? await this.host.interrupt(cardTask.id) : false;

    // Child tasks this answer spawned: an unstarted one closes, a running
    // one whose work has not left the computer is cancelled.
    const cancelled: { key: string; title: string }[] = [];
    for (const child of children) {
      if (TaskService.isClosed(child)) continue;
      if (child.status === "open") {
        this.host.tasks.close(child.id, {
          status: "dropped",
          reason: "cancelled",
          actor: "captain",
          // Saved English beside the fact (docs/i18n.md, "Saved facts").
          text: inLanguage(SOURCE_LANGUAGE, () => m.taskUndoClosedChild()),
        });
      } else {
        await this.host.cancel(child.id);
      }
      cancelled.push({ key: child.key, title: child.title });
    }

    // The first mate's own card, answered into a turn that may have acted on
    // it: it hears the choice undone once, on the lane its turn reads. A
    // choice still waiting is withdrawn and nothing acted, so it hears
    // nothing; one a turn claimed, or that already left the lane, may have
    // been acted on, so it does.
    if (card.author === "firstmate" && !withdrawn) {
      this.host.wakeFirstmate(
        { facts: { kind: "card-choice-undone", card: { id: card.id, title: card.title } } },
        card.taskId,
      );
    }
    const reopenedTask =
      cardTask && reopenable ? this.host.tasks.reopen(cardTask.id, reopenable) : false;
    this.host.cards.putOffs.dropFor(card.id);
    const opened = this.reopen(card);
    if (!opened) return { outcome: "refused", reason: "unknown", title: card.title };
    const answers: readonly CardAnswer[] = closing.payload.answers ?? [];
    const carried: ChoiceCarriedRecord | undefined = closing.payload.carried;
    this.host.drafts.seed(card.id, opened.lifecycleId, {
      answers,
      ...(carried?.notes?.length ? { notes: carried.notes } : {}),
    });
    const record: CardUndoRecord = {
      observationSeq: closing.seq,
      cardId: card.id,
      lifecycleId: closing.lifecycleId,
      undoneAt: now,
      outcome: interrupted
        ? "interrupted"
        : withdrawn
          ? "withdrawn"
          : card.author === "firstmate"
            ? "woken"
            : "reopened",
      cancelledTasks: cancelled.map((entry) => entry.key),
    };
    this.host.cardStore.undos.recordCardUndo({ ...record, at: record.undoneAt });
    return {
      outcome: "undone",
      cardId: card.id,
      title: card.title,
      stopped: [
        ...(interrupted ? (["turn"] as const) : []),
        ...(withdrawn && !interrupted ? (["wake"] as const) : []),
        ...(cancelled.length > 0 ? (["children"] as const) : []),
        ...(!interrupted && !withdrawn && cancelled.length === 0 ? (["nothing"] as const) : []),
      ],
      cancelledTasks: cancelled,
      taskReopened: reopenedTask,
    };
  }

  /**
   * The tasks this answer filed under the card's task after its choice: a
   * plan's parts, a step the first mate spawned, a follow-up. Read by the
   * stored parent edge and the choice's time, never by titles.
   */
  private childrenOf(task: TaskRecord | undefined, since: number): TaskRecord[] {
    if (!task) return [];
    return this.host.tasks
      .list()
      .filter((record) => record.parentId === task.id && record.createdAt >= since);
  }
  /**
   * The card back on the stack through the one door a host card is raised by
   * (`put`), with its row reopened, its old closes cleared and the restore
   * cause, at the top so the captain meets it again.
   */
  private reopen(card: Card): Card | undefined {
    const stored = this.host.cardStore.get(card.id);
    if (!stored) return undefined;
    const {
      ended: _ended,
      awaiting: _awaiting,
      minimized: _minimized,
      sentBackAt: _sentBackAt,
      ...kept
    } = stored;
    const top = Math.max(0, ...this.host.cards.snapshot().map((each) => each.priority ?? 0)) + 1;
    this.host.cards.put({ ...kept, status: "ready", priority: top }, { restore: true });
    return this.host.cardStore.get(card.id);
  }
}
