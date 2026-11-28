// #1990 D-F2/D-F3: scan-shellcheck.sh must fail, with a clear line, when
// shellcheck produces no report; it must never write an empty clean report.
// The script is copied into a scratch repository beside a stub
// ensure-shellcheck.sh that hands back a fake shellcheck.

import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const realScript = join(dirname(fileURLToPath(import.meta.url)), "scan-shellcheck.sh");
const dirs = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

// mode: "empty" (exit 0, no output), "crash" (exit 139, no output), "clean", "findings"
function run(mode) {
  const root = mkdtempSync(join(tmpdir(), "scan-shellcheck-"));
  dirs.push(root);
  mkdirSync(join(root, "scripts", "ci"), { recursive: true });
  copyFileSync(realScript, join(root, "scripts", "ci", "scan-shellcheck.sh"));
  const fake = join(root, "fake-shellcheck");
  writeFileSync(
    fake,
    `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "version: 0.0.0"; exit 0; fi
case "${mode}" in
  empty) exit 0 ;;
  crash) echo "shellcheck: killed" >&2; exit 139 ;;
  clean) echo '{"comments":[]}'; exit 0 ;;
  findings) echo '{"comments":[{"file":"a.sh","line":1,"level":"warning","code":2086}]}'; exit 1 ;;
esac
`,
  );
  chmodSync(fake, 0o755);
  writeFileSync(join(root, "scripts", "ci", "ensure-shellcheck.sh"), `#!/usr/bin/env bash\necho ${fake}\n`);
  writeFileSync(join(root, "a.sh"), "#!/usr/bin/env bash\necho hi\n");
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q");
  git("add", ".");
  const result = spawnSync("bash", [join(root, "scripts", "ci", "scan-shellcheck.sh")], { cwd: root, encoding: "utf8" });
  const report = join(root, ".orbit-code-scan", "shellcheck.json");
  return { result, report: existsSync(report) ? readFileSync(report, "utf8") : undefined };
}

const isCleanEmptyReport = (text) => text !== undefined && (JSON.parse(text).comments ?? []).length === 0;

describe("scan-shellcheck.sh with no report (#1990 D-F2, D-F3)", () => {
  it("fails with a clear line when shellcheck exits 0 and writes nothing", () => {
    const { result, report } = run("empty");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no report produced");
    expect(isCleanEmptyReport(report)).toBe(false);
  });

  it("fails with a clear line when shellcheck crashes without a report", () => {
    const { result, report } = run("crash");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no report produced");
    expect(isCleanEmptyReport(report)).toBe(false);
  });

  // Passes before the fix: it guards that the fix does not turn a real clean run into a failure.
  it("still passes on a real clean run with no findings", () => {
    const { result, report } = run("clean");
    expect(result.status).toBe(0);
    expect(JSON.parse(report).comments).toEqual([]);
  });

  // Passes before the fix: findings stay report-only.
  it("still exits 0 when shellcheck reports findings", () => {
    const { result, report } = run("findings");
    expect(result.status).toBe(0);
    expect(JSON.parse(report).comments).toHaveLength(1);
  });
});
