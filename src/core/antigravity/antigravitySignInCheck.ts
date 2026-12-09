import { mkdirSync, rmSync } from "node:fs";
import type { ThinkingLevel } from "../session/session";
import { ACP_AUTH_REQUIRED, AcpConnection, AcpError, isRecord } from "./acpConnection";
import {
  isOfferedAntigravityModel,
  modelChoiceOf,
  type OfferedModel,
  offeredThinkingLevels,
} from "./acpReading";
import { buildAgyFolderLaunch, hasAntigravityTokenFile } from "./antigravityFolder";

/**
 * Whether the installed Antigravity is already signed in, asked of the
 * program itself over its own protocol (INF-8539's approved plan,
 * docs/antigravity-client.md "Signing in"): `initialize`, then
 * `session/new` with no tool servers, then `session/close`, and the program
 * is stopped. No prompt is sent, so nothing of the plan is spent, and the
 * program runs in a folder the app owns (`--gemini-dir`), never the
 * person's own Antigravity folder, so their rules, hooks and servers stay
 * out.
 *
 * Only an opened session counts as signed in. The program answers a
 * missing, expired or revoked sign-in with the protocol's `auth_required`
 * (-32000); that, the time limit, an exit or any other answer is not signed
 * in, and the caller runs the program's own sign-in instead.
 */

/** How long the whole check may take, the program's start included. */
export const SIGN_IN_CHECK_MS = 20_000;

export type SignInCheck =
  | {
      signedIn: true;
      /** The plan tier the program named (`_meta.antigravity.tier.name`), when it named one. */
      tier?: string;
      /** The models the opened session offered. */
      offered: OfferedModel[];
      /**
       * The thinking levels the program named for each model, by model id: its
       * own `thought_level` options, an empty list for a model that offers
       * none, and no entry for one it did not name.
       */
      levels?: Record<string, ThinkingLevel[]>;
    }
  | { signedIn: false; why: "signed-out" | "timed-out" | "stopped" | "other" };

export type SignInCheckOptions = {
  /** The program and its leading arguments; the check adds `acp --gemini-dir <folder>`. */
  program: { command: string; args: readonly string[] };
  env: NodeJS.ProcessEnv;
  /** The app-owned folder the program reads as its home; removed after the check unless `keepFolder`. */
  folder: string;
  /** When true, runs against an account's own folder with file-token storage forced and checks the token file first. */
  ownFolder?: boolean;
  /** Which folder launcher kind is running (`sign-in-check` by default). */
  launcherKind?: "sign-in-check" | "offer-check";
  /** When true, keeps `folder` in place after the check instead of removing it. */
  keepFolder?: boolean;
  clientVersion: string;
  waitMs?: number;
  signal?: AbortSignal;
  /**
   * Read each offered Gemini model's thinking levels too, by moving the
   * opened session to it and taking the levels its answer names (the offer
   * check does; a sign-in check keeps to the model it opened on).
   */
  readLevels?: boolean;
};

/** How long the models' thinking levels may take together, inside the check's own limit. */
const MODEL_LEVELS_MS = 3_000;
/** How long one model's switch may take before the rest are left for the next check. */
const MODEL_LEVELS_EACH_MS = 1_000;

/** The protocol version the app speaks, as `antigravitySession.ts` does. */
const ACP_PROTOCOL_VERSION = 1;

export async function checkSignIn(options: SignInCheckOptions): Promise<SignInCheck> {
  const { folder } = options;
  if (options.ownFolder && !hasAntigravityTokenFile(folder)) {
    return { signedIn: false, why: "signed-out" };
  }
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  } catch {
    return { signedIn: false, why: "other" };
  }
  const launch = options.ownFolder
    ? buildAgyFolderLaunch({
        kind: options.launcherKind ?? "sign-in-check",
        baseArgs: options.program.args,
        geminiDir: folder,
        env: options.env,
      })
    : {
        args: [...options.program.args, "acp", "--gemini-dir", folder],
        env: options.env,
      };
  const acp = new AcpConnection(
    {
      command: options.program.command,
      args: launch.args,
      cwd: folder,
      env: launch.env,
    },
    // The check answers no question the program asks: it runs nothing.
    async () => {
      throw new AcpError(-32601, "Infinitary only checks the sign-in here.");
    },
  );
  let timedOut = false;
  const stop = () => void acp.close(500);
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, options.waitMs ?? SIGN_IN_CHECK_MS);
  timer.unref?.();
  options.signal?.addEventListener("abort", stop, { once: true });
  try {
    await acp.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "infinitary", title: "Infinitary", version: options.clientVersion },
    });
    const opened = await acp.request("session/new", { cwd: folder, mcpServers: [] });
    if (!isRecord(opened) || typeof opened.sessionId !== "string" || !opened.sessionId) {
      return { signedIn: false, why: "other" };
    }
    const levels = await modelLevels(acp, opened, options.readLevels === true);
    // The session opened: that is the answer. Closing it is good manners,
    // and a program that refuses or never answers the close changes nothing.
    await acp.request("session/close", { sessionId: opened.sessionId }, 2_000).catch(() => {});
    const tier = tierOf(opened);
    return {
      signedIn: true,
      ...(tier ? { tier } : {}),
      offered: modelChoiceOf(opened).offered,
      ...(Object.keys(levels).length > 0 ? { levels } : {}),
    };
  } catch (caught) {
    if (timedOut) return { signedIn: false, why: "timed-out" };
    if (caught instanceof AcpError && caught.code === ACP_AUTH_REQUIRED) {
      return { signedIn: false, why: "signed-out" };
    }
    return { signedIn: false, why: acp.alive ? "other" : "stopped" };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
    await acp.close(500);
    if (!options.keepFolder) {
      // Only the program's answer decides. A folder something still holds,
      // such as a helper the stopped program started or, on Windows, a
      // process working in it, stays for the next check to reuse.
      try {
        rmSync(folder, { recursive: true, force: true });
      } catch {}
    }
  }
}

/**
 * The thinking levels a `session/new` answer names, and when asked, every
 * other offered Gemini model's too: each model offers its own, so the
 * session is moved to each and its answer's full option list read
 * (docs/antigravity-client.md, "The model list"). A refused or slow switch
 * leaves that model unnamed and stops the rest, so the check still answers
 * with what it heard; no prompt is sent and nothing of the plan is spent.
 */
async function modelLevels(
  acp: AcpConnection,
  opened: Record<string, unknown>,
  readOthers: boolean,
): Promise<Record<string, ThinkingLevel[]>> {
  const choice = modelChoiceOf(opened);
  const levels: Record<string, ThinkingLevel[]> = {};
  const current = offeredThinkingLevels(opened);
  // The answer's options are the opening model's, and a model the app does not
  // offer keeps no row: record them only for a Gemini model the program lists.
  const opening = choice.offered.find((model) => model.id === choice.current);
  if (current && opening && isOfferedAntigravityModel(opening)) levels[opening.id] = current;
  if (!readOthers || !choice.configId) return levels;
  const deadline = Date.now() + MODEL_LEVELS_MS;
  for (const model of choice.offered.filter(isOfferedAntigravityModel)) {
    if (model.id === choice.current) continue;
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      const reply = await acp.request(
        "session/set_config_option",
        {
          sessionId: opened.sessionId,
          configId: choice.configId,
          value: model.id,
        },
        Math.min(left, MODEL_LEVELS_EACH_MS),
      );
      // The reply lists the options of the model the session now runs on: keep
      // them for this model only when the program's own answer says the switch
      // reached it, never another model's levels under its name.
      if (modelChoiceOf(reply).current !== model.id) continue;
      const named = offeredThinkingLevels(reply);
      if (named) levels[model.id] = named;
    } catch {
      break;
    }
  }
  return levels;
}

/** The plan tier a `session/new` answer names, as the program 1.5.20 names it. */
function tierOf(opened: Record<string, unknown>): string | undefined {
  const meta = isRecord(opened._meta) ? opened._meta : undefined;
  const antigravity = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
  const tier = isRecord(antigravity?.tier) ? antigravity.tier : undefined;
  const name = typeof tier?.name === "string" ? tier.name.trim() : "";
  return name || undefined;
}
