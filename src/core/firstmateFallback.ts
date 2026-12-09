import { isCustomApiProvider } from "@shared/customApi";
import { providerServesRole } from "@shared/providers";
import { type PiModelRefView, sameModelRef } from "@shared/quota";
import type { Flagship } from "./orchestrator/flagship";
import type { SettingsStore } from "./storage/settingsStore";

/**
 * The Settings → Intelligence fallback row's own reads: the gate both model
 * pickers share, and the saved fallback with the seat's record while it
 * answers on it (docs/architecture.md §16.8). Kept out of the dispatcher so
 * the channel table stays a table.
 */
type ModelGate = Pick<Flagship, "servesFirstmate" | "providerNameOf" | "ineligibilityReason">;

type VaultGate = {
  list(providerId: string): { id: string; enabled: boolean }[];
  customChecked(accountId: string, modelId: string): boolean;
};

/**
 * Refuses a model the Firstmate cannot run on, in the picker's own words: the
 * provider's catalog role, and - where it has accounts - one the seat can
 * stand on. A checked custom connection stands on its own model. Thrown, as
 * the main picker always threw it, so the save reports the same reason.
 */
export function assertFirstmateModelRef(
  model: PiModelRefView,
  flagship: ModelGate,
  vault: VaultGate,
): void {
  const checked = isCustomApiProvider(model.provider)
    ? vault
        .list(model.provider)
        .some((account) => account.enabled && vault.customChecked(account.id, model.id))
    : flagship.servesFirstmate(model.provider);
  if (checked) return;
  const account = vault.list(model.provider)[0];
  const name = flagship.providerNameOf(model.provider);
  throw new Error(
    account
      ? (flagship.ineligibilityReason(account.id) ?? `${name} cannot run your first mate.`)
      : providerServesRole(model.provider, "firstmate")
        ? `${name} is not connected.`
        : `${name} cannot run your first mate.`,
  );
}

/**
 * The fallback row's read: the saved fallback, the main model it returns to,
 * and the seat's own record while it answers on the fallback. A record whose
 * save changed is no longer the row's to show.
 */
export function firstmateFallbackView(settings: SettingsStore): {
  model: PiModelRefView | null;
  main: PiModelRefView | null;
  active: { model: PiModelRefView; at: number } | null;
} {
  const model = settings.getFirstmateFallbackModel();
  const active = settings.getFirstmateFallbackActive();
  return {
    model,
    main: settings.getFirstmateModel(),
    active:
      active && sameModelRef(active.model, model) ? { model: active.model, at: active.at } : null,
  };
}
