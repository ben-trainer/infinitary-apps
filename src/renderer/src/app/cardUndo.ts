import { CARD_UNDO_WINDOW_MS, type CardUndoResult } from "@shared/cardUndo";
import type { StripRound } from "@shared/conversation";
import type { ThisMac } from "@shared/devices";
import * as m from "@shared/i18n/messages.generated";
import { changesOff, changesOffWords, isView } from "../devices/viewWords";
import type { ShellGet, ShellSet } from "./store";

type Done = Extract<CardUndoResult, { outcome: "undone" }>;
type Refused = Extract<CardUndoResult, { outcome: "refused" }>;
type Reason = Refused["reason"];

/**
 * Taking back the card the captain just answered (docs/card-threads.md,
 * "Taking back a card"): the one line under the input, and the press that
 * asks the core for the card back.
 */
export type CardUndoSlice = {
  /** What the undo last said, or null while it has said nothing: a refusal or what it stopped. */
  cardUndoNotice: string | null;
  /** Takes back the card `cardId` names, or else the newest card answer not yet taken back. */
  undoCard: (cardId?: string) => Promise<void>;
  dismissCardUndo: () => void;
};

/** Why an undo was refused, in the window's language (the core sends the typed reason). */
export function cardUndoRefusal(result: Refused): string {
  const reasons: Record<Reason, () => string> = {
    none: () => m.cardUndoNone(),
    unknown: () => m.cardUndoUnknown(),
    "already-open": () => m.cardUndoAlreadyOpen(),
    "past-window": () => m.cardUndoPastWindow(),
    effect: () => m.cardUndoEffect(),
    granted: () => m.cardUndoGranted(),
    "not-captain": () => m.cardUndoNotCaptain(),
    settled: () =>
      result.taskKey === undefined
        ? m.cardUndoSettledItself()
        : m.cardUndoSettled({ task: result.taskKey }),
    "child-work": () =>
      result.taskKey === undefined
        ? m.cardUndoChildWorkItself()
        : m.cardUndoChildWork({ task: result.taskKey }),
  };
  return reasons[result.reason]();
}

/** What a taken-back card says it stopped, one line: the card is back and this is what went with it. */
export function cardUndoneWords(result: Done): string {
  const said = [m.cardUndoReopened({ title: result.title })];
  if (result.stopped.includes("turn")) said.push(m.cardUndoStoppedTurn());
  if (result.stopped.includes("wake")) said.push(m.cardUndoStoppedWake());
  if (result.stopped.includes("children")) said.push(m.cardUndoStoppedChildren());
  if (result.taskReopened) said.push(m.cardUndoTaskReopened());
  return said.join(" ");
}

/**
 * The card the strip's undo control names: the newest round, while it is a
 * card answer inside the minute that has not been taken back, on a window
 * that may make changes. The core checks the same window again and refuses
 * past it.
 */
export function undoableCard(
  round: StripRound | undefined,
  now: number,
  thisMac: ThisMac | null,
): string | undefined {
  if (changesOff(thisMac)) return undefined;
  if (round?.kind !== "choice" || round.undone) return undefined;
  const id = round.card?.id;
  if (id === undefined) return undefined;
  return now - round.at <= CARD_UNDO_WINDOW_MS ? id : undefined;
}

/** How long until that card leaves the window, in ms; null once it has or never could. */
export function undoableFor(round: StripRound | undefined, now: number): number | null {
  if (round?.kind !== "choice") return null;
  const left = round.at + CARD_UNDO_WINDOW_MS - now + 1;
  return left > 0 ? left : null;
}

export function cardUndoSlice(set: ShellSet, get: ShellGet): CardUndoSlice {
  return {
    cardUndoNotice: null,
    undoCard: async (cardId) => {
      // A view whose home only reads and works cannot change it: say why, as
      // every other change there does (docs/view.md).
      const mac = get().thisMac;
      if (changesOff(mac) && isView(mac)) {
        set({ cardUndoNotice: changesOffWords(mac) });
        return;
      }
      const result = await window.infinitary.cards
        .undo(cardId === undefined ? {} : { cardId })
        .catch(() => null);
      if (result === null) {
        set({ cardUndoNotice: m.cardUndoFailed() });
        return;
      }
      set({
        cardUndoNotice:
          result.outcome === "undone" ? cardUndoneWords(result) : cardUndoRefusal(result),
      });
    },
    dismissCardUndo: () => set({ cardUndoNotice: null }),
  };
}
