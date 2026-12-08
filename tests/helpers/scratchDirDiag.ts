// Diagnostic only, on a tmp/ branch: logs every write that lands under a
// custom-account-store scratch folder after the scratch cleanup removed it.
import { createRequire, syncBuiltinESMExports } from "node:module";

const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
type Diag = { removed: Set<string>; out: string };
const KEY = Symbol.for("infinitary.tests.scratchDirDiag");
const holder = globalThis as { [KEY]?: Diag };

function currentFile(): string {
  const state = (globalThis as { __vitest_worker__?: { filepath?: string } }).__vitest_worker__;
  return state?.filepath ?? "?";
}

function log(entry: Record<string, unknown>) {
  try {
    fs.appendFileSync(
      holder[KEY]?.out ?? "/dev/null",
      `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, file: currentFile(), ...entry })}\n`,
    );
  } catch {}
}

function matches(path: unknown): string | undefined {
  const diag = holder[KEY];
  if (!diag || typeof path !== "string") return undefined;
  for (const dir of diag.removed) if (path === dir || path.startsWith(`${dir}/`)) return dir;
  return undefined;
}

export function installScratchDiag(): Diag {
  const existing = holder[KEY];
  if (existing) return existing;
  const diag: Diag = { removed: new Set(), out: process.env.SCRATCH_DIAG_OUT ?? "/dev/null" };
  holder[KEY] = diag;
  const target = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  const names = [
    "mkdirSync",
    "mkdir",
    "writeFileSync",
    "writeFile",
    "appendFileSync",
    "appendFile",
    "openSync",
    "open",
    "renameSync",
    "rename",
    "copyFileSync",
    "cpSync",
    "symlinkSync",
  ];
  for (const name of names) {
    const original = target[name];
    if (typeof original !== "function") continue;
    target[name] = function (this: unknown, ...args: unknown[]) {
      const path = name.startsWith("rename") || name.startsWith("copy") || name.startsWith("cp") || name.startsWith("symlink") ? args[1] : args[0];
      const dir = matches(String(path));
      if (dir) log({ op: name, path: String(path), dir, stack: new Error().stack });
      return original.apply(this, args);
    };
  }
  const promises = fs.promises as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["mkdir", "writeFile", "appendFile", "open", "rename", "copyFile", "cp"]) {
    const original = promises[name];
    if (typeof original !== "function") continue;
    promises[name] = function (this: unknown, ...args: unknown[]) {
      const path = name === "rename" || name === "copyFile" || name === "cp" ? args[1] : args[0];
      const dir = matches(String(path));
      if (dir) log({ op: `promises.${name}`, path: String(path), dir, stack: new Error().stack });
      return original.apply(fs.promises, args);
    };
  }
  syncBuiltinESMExports();
  process.once("exit", () => {
    for (const dir of diag.removed) if (fs.existsSync(dir)) log({ op: "exists-at-exit", dir });
  });
  return diag;
}

export function noteRemoved(dirs: Iterable<string>) {
  const diag = installScratchDiag();
  for (const dir of dirs) {
    if (!dir.includes("custom-account-store-")) continue;
    if (fs.existsSync(dir)) {
      let listing: string[] = [];
      try {
        listing = fs.readdirSync(dir, { recursive: true }) as string[];
      } catch {}
      log({ op: "left-after-rm", dir, listing });
    }
    diag.removed.add(dir);
  }
}
