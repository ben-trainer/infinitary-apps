import { z } from "zod";

import { TAKE_BACK_WINDOW_MS } from "./takeBack";

/**
 * Taking back a card the captain just answered (`docs/card-threads.md`,
 * "Taking back a card"): Ctrl+Z/Cmd+Z outside a text field, the newest card
 * round's Undo control, or the `cards.undo` command reopens the last card a
 * choice, a note's Got it or Done, or a put-off closed, and stops or reopens
 * what that answer started. The core answers with typed facts only, so every
 * word a person reads comes from the catalog.
 */

/**
 * How long after a card closes the captain may take it back: one minute, the
 * same window a sent message may be taken back in (`TAKE_BACK_WINDOW_MS`).
 */
export const CARD_UNDO_WINDOW_MS = TAKE_BACK_WINDOW_MS;

/**
 * Why nothing came back. Each is a closed typed fact, never read from a
 * button's words: the renderer words them from the catalog.
 */
export const CARD_UNDO_REFUSALS = [
  /** Nothing was answered inside the window. */
  "none",
  /** The card was answered longer ago than the window. */
  "past-window",
  /** The chosen action carries an effect: a merge, a discard, a write, an open or a host operation. */
  "effect",
  /** The choice granted an allowance or a live-validation permission. */
  "granted",
  /** The work the card answered is settled: merged, discarded, landed, released or purged. */
  "settled",
  /** Work the answer started has already merged, pushed or run. */
  "child-work",
  /** The card is open again already. */
  "already-open",
  /** The card, its task or its record is gone. */
  "unknown",
] as const;
export type CardUndoRefusal = (typeof CARD_UNDO_REFUSALS)[number];

/** What an undo stopped, as the card's chrome says it. */
export const CARD_UNDO_STOPS = ["turn", "wake", "children", "nothing"] as const;
export type CardUndoStop = (typeof CARD_UNDO_STOPS)[number];

/** A task the undo cancelled, named for the words beside the reopened card. */
export const cardUndoCancelledTaskSchema = z.strictObject({
  key: z.string(),
  title: z.string(),
});
export type CardUndoCancelledTask = z.infer<typeof cardUndoCancelledTaskSchema>;

export const cardUndoRequestSchema = z.strictObject({
  /** The card a past round names; absent takes the newest card answer not yet taken back. */
  cardId: z.string().min(1).max(128).optional(),
});
export type CardUndoRequest = z.infer<typeof cardUndoRequestSchema>;

export const cardUndoResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("undone"),
    cardId: z.string(),
    title: z.string(),
    stopped: z.array(z.enum(CARD_UNDO_STOPS)),
    cancelledTasks: z.array(cardUndoCancelledTaskSchema),
    /** Whether a closed task row came back open with the card. */
    taskReopened: z.boolean(),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    reason: z.enum(CARD_UNDO_REFUSALS),
    /** The card the captain aimed at, when one was found. */
    title: z.string().optional(),
    /** The effect that made the choice irreversible, such as `merge`. */
    effect: z.string().optional(),
    /** The settled work's key, when one was named. */
    taskKey: z.string().optional(),
  }),
]);
export type CardUndoResult = z.infer<typeof cardUndoResultSchema>;
