import { ANTIGRAVITY_PROVIDER_ID } from "@shared/antigravity";
import type { ReasoningCapabilities } from "@shared/modelSlots";
import type { CatalogReader, ServedModel } from "../models/servedModels";
import { isRunnableAntigravityModel, type OfferedModel } from "./acpReading";

/**
 * Infinitary's shipped Antigravity catalog (docs/model-lists.md): what an
 * Antigravity account serves until a session or the offer check has named
 * the models the program offers this sign-in, and again whenever that list
 * is not in hand. Every model the program offers, its Orchestrator pairings
 * aside (the captain lifted the Gemini-only rule, INF-3776 and INF-7957).
 * The program names a model by its family in its model choice and sets the
 * thinking level apart, so ids carry no level.
 *
 * The program asks Google which models a sign-in may use, whatever its own
 * version, so this names the models of its recorded answer
 * (`tests/fixtures/antigravity/session-new.json`). A model Google stops
 * offering is refused at the account's first session, which then hands
 * over the program's own list; replace the fixture with the program's new
 * answer and this list with its models.
 */
export const ANTIGRAVITY_MODELS: ReadonlyArray<{ id: string; name: string }> = [
  // A model's own name, as the program writes it.
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }, // i18n-exempt: a model's own name
  { id: "gemini-4-neon", name: "Gemini 4 Neon" }, // i18n-exempt: a model's own name
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon" }, // i18n-exempt: a model's own name
  { id: "claude-opus-5-5", name: "Claude Opus 5.5" }, // i18n-exempt: a model's own name
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }, // i18n-exempt: a model's own name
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
 * The thinking levels an Antigravity crewmate opens at: the program offers
 * Low, Medium, High and Extra high as its own choice beside the model, and
 * the session picks among what it offers when it opens
 * (`openingThinking`). A model that offers fewer has the level clipped to
 * the nearest below it.
 */
export function antigravityReasoningCapabilities(): ReasoningCapabilities {
  return { levels: ["low", "medium", "high", "xhigh"] };
}

/**
 * The models the program last offered each account, every one Infinitary can
 * run from that sign-in. A session hands them over when its conversation
 * opens, as does the background offer check, which opens a session with no
 * prompt (`AntigravityHome.checkOffers`), so the list is the program's own
 * answer on that sign-in (docs/antigravity-client.md, "The model list").
 */
export class AntigravityOffers {
  private readonly offered = new Map<string, ServedModel[]>();
  private readonly heard = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Keeps what a session saw; true when it changed what the account offers. */
  note(accountId: string, models: readonly OfferedModel[]): boolean {
    const runnable = models
      .filter(isRunnableAntigravityModel)
      .map((model) => ({ id: model.id, name: model.name }));
    if (runnable.length === 0) return false;
    this.heard.set(accountId, this.now());
    const before = this.offered.get(accountId);
    if (before && sameModels(before, runnable)) return false;
    this.offered.set(accountId, runnable);
    return true;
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
