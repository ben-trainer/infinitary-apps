import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import type { ReasoningCapabilities } from "@shared/modelSlots";
import type { CatalogReader, ServedModel } from "../models/servedModels";
import type { ThinkingLevel } from "../session/session";
import { isOfferedAntigravityModel, type OfferedModel } from "./acpReading";

/**
 * Infinitary's shipped Antigravity catalog (docs/model-lists.md): what an
 * Antigravity account serves until a session or the offer check has named
 * the models the program offers this sign-in, and again whenever that list
 * is not in hand. Gemini models only (INF-3776, kept by INF-7957): Google's
 * ACP page offers its other models only to the editors it lists. The program names a model by its family in its model
 * choice and sets the thinking level apart, so ids carry no level.
 *
 * The program asks Google which models a sign-in may use, whatever its own
 * version, so this names the model choice of its recorded answer
 * (`tests/fixtures/antigravity/session-new.json`). A model Google stops
 * offering is refused at the account's first session, which then hands
 * over the program's own list; replace the fixture with the program's new
 * answer and this list with its model.
 */
export const ANTIGRAVITY_MODELS: ReadonlyArray<{ id: string; name: string }> = [
  // i18n-exempt: a model's own name
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
];

/** Availability contributed by a connected Antigravity account, each model by its name. */
export function antigravityAvailableModels(): { provider: string; id: string; name: string }[] {
  return ANTIGRAVITY_MODELS.map((model) => ({
    provider: ANTIGRAVITY_PROVIDER_ID,
    id: model.id,
    name: model.name,
  }));
}

/**
 * The thinking levels one Antigravity model offers, as the program last
 * named them (docs/antigravity-client.md, "The model list"): its own
 * `thought_level` options beside that model, which the session picks among
 * when it opens (`openingThinking`). A model the program named no thought
 * level for offers none and keeps its own. Until the program has named a
 * model's levels, Low, Medium and High stand, the three it has always
 * offered, so the picker never offers a level no answer named.
 */
export function antigravityReasoningCapabilities(
  levels?: readonly ThinkingLevel[],
): ReasoningCapabilities {
  if (!levels) return { levels: ["low", "medium", "high"] };
  if (levels.length === 0) return { levels: [], fixed: "default" };
  return { levels: [...levels] };
}

/**
 * The models the program last offered each account, Gemini only, and the
 * thinking levels it named for each. A session hands them over when its
 * conversation opens, as does the background offer check, which opens a
 * session with no prompt (`AntigravityHome.checkOffers`), so the list and
 * the levels are the program's own answer on that sign-in
 * (docs/antigravity-client.md, "The model list").
 */
export class AntigravityOffers {
  private readonly offered = new Map<string, ServedModel[]>();
  private readonly heard = new Map<string, number>();
  /** Each account's thinking levels, by model id; an empty list is a model that offers none. */
  private readonly levels = new Map<string, Map<string, ThinkingLevel[]>>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Keeps what a session saw; true when it changed what the account offers. */
  note(accountId: string, models: readonly OfferedModel[]): boolean {
    const gemini = models
      .filter(isOfferedAntigravityModel)
      .map((model) => ({ id: model.id, name: model.name }));
    if (gemini.length === 0) return false;
    this.heard.set(accountId, this.now());
    // A model the program stopped offering takes its levels with it.
    const levels = this.levels.get(accountId);
    if (levels) {
      for (const id of levels.keys()) {
        if (!gemini.some((model) => model.id === id)) levels.delete(id);
      }
    }
    const before = this.offered.get(accountId);
    if (before && sameModels(before, gemini)) return false;
    this.offered.set(accountId, gemini);
    return true;
  }

  /**
   * Keeps the thinking levels the program named for one model: its own
   * `thought_level` options, or an empty list for a model whose answer
   * lists none, which keeps its own level. True when they changed, so the
   * caller republishes a served list that carries them.
   */
  noteLevels(accountId: string, modelId: string, levels: readonly ThinkingLevel[]): boolean {
    const known = this.levels.get(accountId) ?? new Map<string, ThinkingLevel[]>();
    const before = known.get(modelId);
    const next = [...levels];
    if (before && before.length === next.length && before.every((l, i) => l === next[i]))
      return false;
    known.set(modelId, next);
    this.levels.set(accountId, known);
    return true;
  }

  /**
   * The levels the program named for one model: an empty list when it named
   * none, undefined when it has not named this model's yet. `accountId`
   * names the account that heard it; an account that has not heard this
   * model's takes the first account that has, since one program serves one
   * model's levels alike, as does a caller that names no account.
   */
  levelsOf(modelId: string, accountId?: string): ThinkingLevel[] | undefined {
    const own = accountId ? this.levels.get(accountId)?.get(modelId) : undefined;
    if (own) return own;
    for (const known of this.levels.values()) {
      const levels = known.get(modelId);
      if (levels) return levels;
    }
    return undefined;
  }

  /** When the program last named this account's offers, changed or not. */
  heardAt(accountId: string): number | undefined {
    return this.heard.get(accountId);
  }

  /** The runtime read: the last list a session named, else nothing to read yet. */
  reader(): CatalogReader {
    return async ({ accountId }) => {
      const models = this.offered.get(accountId);
      return models ? { status: "ok", models: [...models] } : { status: "skipped" };
    };
  }
}

function sameModels(a: readonly ServedModel[], b: readonly ServedModel[]): boolean {
  return a.length === b.length && a.every((model, index) => model.id === b[index]?.id);
}
