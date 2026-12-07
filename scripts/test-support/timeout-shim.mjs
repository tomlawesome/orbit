// #2039 ruling v2 section 4 B: the one fake `timeout` both test harnesses put on PATH (timeout-shim.sh says how it
// behaves). A link, not a copy: the shim finds scripts/test-wait.sh next to its real path.
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  if (dir) writeFileSync(join(binDir, ".timeout-shim-dir"), `${dir}\n`);
  return placed;
}
