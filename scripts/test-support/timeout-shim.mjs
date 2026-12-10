// #2039 ruling v2 section 4 B: the one fake `timeout` both test harnesses put on PATH (timeout-shim.sh says how it
// behaves). A link, not a copy: the shim finds scripts/test-wait.sh next to its real path.
import { existsSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const TIMEOUT_SHIM_PATH = join(dirname(fileURLToPath(import.meta.url)), "timeout-shim.sh");

/**
 * Puts the shim at binDir/timeout and returns that path. With `dir`, also binDir/.timeout-shim-dir naming it: the
 * marker directory of a call whose environment lost ORBIT_TIMEOUT_SHIM_DIR (a step run under `env -i`).
 */
export function installTimeoutShim(binDir, dir) {
  const placed = join(binDir, "timeout");
  rmSync(placed, { force: true });
  symlinkSync(TIMEOUT_SHIM_PATH, placed);
  if (dir) {
    writeFileSync(join(binDir, ".timeout-shim-dir"), `${dir}\n`);
    resetTimeoutShim(dir);
  }
  return placed;
}

/** Clears a marker directory at a test's setup: markers, nested-call registrations and fired.log. No shim call clears another's. */
export function resetTimeoutShim(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) if (/^(hung-|ignored-term-|simulated-|nested-)|^fired\.log$/u.test(name)) rmSync(join(dir, name), { force: true });
}

/** The calls the shim ended on a marker in `dir`: { call, marker, status, duration, command } from fired.log. */
export function shimFired(dir) {
  const log = join(dir, "fired.log");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [, call, marker, status, duration, ...command] = line.split(" ");
      return { call, marker, status: Number(status), duration, command: command.join(" ") };
    });
}
