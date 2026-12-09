import type { CardObservation } from "@shared/cards";
import { type ObservationRow, observationOf } from "./cardStore";
import type { AppDatabase } from "./db";

/**
 * Taking back the card the captain just answered (docs/card-threads.md,
 * "Taking back a card"): one row per closing interaction taken back, keyed
 * by that interaction's observation, with what the undo stopped and the
 * tasks it cancelled. `card_observations` stays append-only, so the record
 * keeps the choice and the undo beside it. `CardUndos` is the only writer;
 * the conversation read joins it to mark the round reverted.
 */

/**
 * A closing interaction the captain took back: the observation it named,
 * what the undo stopped, and the tasks it cancelled.
 */
export type CardUndoRecord = {
  observationSeq: number;
  cardId: string;
  lifecycleId: string;
  undoneAt: number;
  outcome: string;
  cancelledTasks: string[];
};

type UndoRow = {
  observation_seq: number;
  card_id: string;
  lifecycle_id: string;
  undone_at: number;
  outcome: string;
  cancelled_tasks_json: string | null;
};

function undoOf(row: UndoRow): CardUndoRecord {
  let cancelled: string[] = [];
  try {
    const read: unknown = row.cancelled_tasks_json ? JSON.parse(row.cancelled_tasks_json) : [];
    if (Array.isArray(read)) cancelled = read.filter((id): id is string => typeof id === "string");
  } catch {
    // A row that cannot be read names no task; the undo itself still stands.
  }
  return {
    observationSeq: row.observation_seq,
    cardId: row.card_id,
    lifecycleId: row.lifecycle_id,
    undoneAt: row.undone_at,
    outcome: row.outcome,
    cancelledTasks: cancelled,
  };
}

/**
 * The table a take-back writes to. Dropping it reverses it: the choice stays
 * in the append-only observations, and every round reads as answered again.
 */
export function createCardUndosTable(db: AppDatabase): void {
  // i18n-exempt: SQL, never shown to a person
  db.exec(`
    CREATE TABLE IF NOT EXISTS card_undos (
      observation_seq INTEGER PRIMARY KEY,
      card_id TEXT NOT NULL,
      lifecycle_id TEXT NOT NULL,
      undone_at INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      cancelled_tasks_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_card_undos_card ON card_undos (card_id, undone_at);
  `);
}

export class CardUndos {
  constructor(private readonly db: AppDatabase) {}

  /**
   * The captain's closing actions no undo has taken back, newest first: the
   * one Ctrl+Z takes, or the card a past round names. A closing action is a
   * choice or a note's own button the captain pressed, never a script's, the
   * app's automatic choice or an author's withdrawal.
   */
  undoableClosings(cardId?: string, limit = 20): Extract<CardObservation, { kind: "action" }>[] {
    const rows = (
      cardId === undefined
        ? this.db
            .prepare(
              // i18n-exempt: SQL, never shown to a person
              `SELECT o.* FROM card_observations AS o
               WHERE o.kind = 'action' AND o.actor = 'captain'
                 AND NOT EXISTS (SELECT 1 FROM card_undos AS u WHERE u.observation_seq = o.seq)
               ORDER BY o.seq DESC LIMIT ?`,
            )
            .all(limit)
        : this.db
            .prepare(
              // i18n-exempt: SQL, never shown to a person
              `SELECT o.* FROM card_observations AS o
               WHERE o.kind = 'action' AND o.actor = 'captain' AND o.card_id = ?
                 AND NOT EXISTS (SELECT 1 FROM card_undos AS u WHERE u.observation_seq = o.seq)
               ORDER BY o.seq DESC LIMIT ?`,
            )
            .all(cardId, limit)
    ) as ObservationRow[];
    return rows.flatMap((row) => {
      const observation = observationOf(row);
      return observation?.kind === "action" &&
        observation.payload.closes &&
        observation.payload.recognized
        ? [observation]
        : [];
    });
  }

  /** The newest undo a card's row took back, when it has one. */
  cardUndoOf(cardId: string): CardUndoRecord | undefined {
    const row = this.db
      .prepare(
        // i18n-exempt: SQL, never shown to a person
        "SELECT * FROM card_undos WHERE card_id = ? ORDER BY undone_at DESC, observation_seq DESC LIMIT 1",
      )
      .get(cardId) as UndoRow | undefined;
    return row ? undoOf(row) : undefined;
  }

  /**
   * Record that the captain took one closing interaction back. The
   * observation stays as it was: `card_undos` is the undo's own row.
   */
  recordCardUndo(input: {
    observationSeq: number;
    cardId: string;
    lifecycleId: string;
    at: number;
    outcome: string;
    cancelledTasks: readonly string[];
  }): void {
    this.db
      .prepare(
        // i18n-exempt: SQL, never shown to a person
        `INSERT INTO card_undos
           (observation_seq, card_id, lifecycle_id, undone_at, outcome, cancelled_tasks_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(observation_seq) DO NOTHING`,
      )
      .run(
        input.observationSeq,
        input.cardId,
        input.lifecycleId,
        input.at,
        input.outcome,
        JSON.stringify([...input.cancelledTasks]),
      );
  }
}
