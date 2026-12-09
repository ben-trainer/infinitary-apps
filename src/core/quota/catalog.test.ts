import type { QuotaProviderView } from "@shared/quota";
import { allowanceSpent } from "@shared/quotaSignals";
import { describe, expect, it } from "vitest";
import { effectiveFromProvider } from "./catalog";

/**
 * Intent: the captain's choice that Antigravity's Claude models draw on the
 * plan's Claude and GPT pool (docs/antigravity-client.md, "The allowance"):
 * on one account, a spent Gemini week leaves a Claude model its own room and
 * still reads a Gemini model as spent.
 */

const NOW = Date.parse("2026-11-12T05:40:00Z");

const antigravity = (geminiPercent: number): QuotaProviderView => ({
  provider: "google-antigravity",
  label: "Antigravity",
  status: "ok",
  stale: false,
  windows: [
    {
      id: "seven_day",
      label: "weekly",
      percentRemaining: geminiPercent,
      resetsAtMs: Date.parse("2026-11-19T02:32:13Z"),
      windowSeconds: 604_800,
    },
    {
      id: "model:claude",
      label: "weekly (Claude)",
      percentRemaining: 100,
      resetsAtMs: Date.parse("2026-11-19T05:53:45Z"),
      windowSeconds: 604_800,
    },
  ],
});

describe("Antigravity's two pools", () => {
  it("leaves a Claude model its own week when the Gemini week is spent", () => {
    const claude = effectiveFromProvider(antigravity(0), NOW, "claude-opus-5-5");

    expect(claude.effectivePercentRemaining).toBe(100);
    expect(allowanceSpent(claude)).toBe(false);
  });

  it("reads a Gemini model as spent when the Gemini week is spent", () => {
    const gemini = effectiveFromProvider(antigravity(0), NOW, "gemini-4-neon");

    expect(gemini.effectivePercentRemaining).toBe(0);
    expect(allowanceSpent(gemini)).toBe(true);
  });
});
