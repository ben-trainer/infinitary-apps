import type { CardAction } from "@shared/cards";
import { CardStore } from "../../../src/core/storage/cardStore";
import { openDatabase } from "../../../src/core/storage/db";
import type { HomeRead } from "../browserFreshHome";

const CARD_ID = "card-form-undo-mac";

type Input = {
  title: string;
  body: string;
  actions: CardAction[];
};

export const asked: HomeRead[] = [["inf:cards:thread", [CARD_ID]]];

export default function seed(userDataDir: string, { title, body, actions }: Input): void {
  const db = openDatabase(userDataDir);
  try {
    const store = new CardStore(db);
    store.upsert({
      id: CARD_ID,
      title,
      author: "firstmate",
      priority: 50,
      meta: "firstmate",
      body,
      status: "ready",
      createdAt: Date.now(),
      actions,
    });
  } finally {
    db.close();
  }
}
