import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

// #1231: the files a shell script sources, followed through the files they
// source in turn, as absolute paths of files that exist under scripts/ci/ or
// scripts/. A `source` or `.` line counts when it names a `*.sh` file; only the
// file name is read, whatever variable or directory precedes it.
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export function sourcedFiles(scriptPath, seen = new Set()) {
  const found = [];
  for (const line of readFileSync(scriptPath, "utf8").split("\n")) {
    const sourcing = /^\s*(?:source|\.)\s+(.+)$/u.exec(line);
    if (!sourcing) continue;
    const name = /([\w.-]+\.sh)\b/u.exec(sourcing[1])?.[1];
    if (name === undefined) continue;
    const file = [join(REPO_ROOT, "scripts", "ci", basename(name)), join(REPO_ROOT, "scripts", basename(name))].find(existsSync);
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    found.push(file, ...sourcedFiles(file, seen));
  }
  return found;
}

export const repoRoot = REPO_ROOT;
