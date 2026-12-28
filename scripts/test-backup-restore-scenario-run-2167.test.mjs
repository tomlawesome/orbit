import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

/*
 * #2167 points 8 and 9, and how a failing scenario ends.
 *
 * The script's real `run_scenario`, `report_unfinished_scenario`,
 * `print_summary`, `cleanup`, `scenario_table` and the line that runs the table
 * are cut out of the script's text and run in a small bash harness. Every
 * command the table names is replaced by a stub that logs, sleeps a set time or
 * fails in a set way; Docker is not involved. The harness runs under the same
 * `set -Eeuo pipefail` and EXIT trap as the script.
 *
 * The failure tests are also run on a copy of the script with
 * `scenario_table run_scenario || true`, which switches `set -e` off for every
 * scenario: the checks must flag that copy.
 */

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const drillPath = join(scriptsDir, "test-backup-restore.sh");
const scratchDirs = [];
afterEach(() => {
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop(), { recursive: true, force: true });
});

const HARNESS = String.raw`
set -Eeuo pipefail
extract() { awk -v f="$1" '$0 ~ "^" f "\\(\\) \\{" {p=1} p {print} p && /^}/ {exit}' "$DRILL_SRC"; }
for f in scenario_table bundle_case scenario_selected list_scenario run_scenario report_unfinished_scenario print_summary cleanup; do
  eval "$(extract "$f")"
done
eval "$(grep -E '^(scenario_group|scenario_current|scenario_started|completed_scenarios)=' "$DRILL_SRC")"
scenario_group="$SCEN_GROUP"
torn_down=0 key_backup="" touched=0 own_stack=0 backup_path="" recovery_bundle_path="" maintenance_backup_path=""
test_directory="" evidence_dir="" real_document=1
collect_evidence() { printf 'stub: evidence collected\n' >&2; }
restore_deployment() { :; }
remove_own_stack() { :; }

stub() {
  printf 'ran %s\n' "$scenario_current" >> "$LOG"
  # shell-sleep-ok -- a real lapse: the drill reports how long each scenario took
  if [[ "$scenario_current" == "$STUB_SLEEP_AT" ]]; then sleep "$STUB_SLEEP"; fi
  if [[ "$scenario_current" == "$STUB_FAIL_AT" ]]; then
    printf 'mid-before %s\n' "$scenario_current" >> "$LOG"
    case "$STUB_KIND" in
      command) false ;;
      pipeline) false | cat >/dev/null ;;
      substitution) local value; value="$(false)" ;;
    esac
    printf 'mid-after %s\n' "$scenario_current" >> "$LOG"
  fi
}
capture() { shift 2; printf '%s\n' "$1"; }
for command_name in $(scenario_table capture | sort -u); do
  [[ "$command_name" == bundle_case ]] || eval "$command_name() { stub \"\$@\"; }"
done
bundle_case() { stub; }
trap cleanup EXIT
trap 'last_error="line $LINENO: $BASH_COMMAND"' ERR

eval "$(grep -m1 -E '^scenario_table run_scenario' "$DRILL_SRC")"
print_summary
`;

function runHarness({ group = "", failAt = "", kind = "command", sleepAt = "", src = drillPath } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-drill-2167-run-"));
  scratchDirs.push(dir);
  const harness = join(dir, "harness.sh");
  const log = join(dir, "log");
  writeFileSync(harness, HARNESS);
  writeFileSync(log, "");
  const result = failOnProcessDeadline(
    spawnSync("bash", [harness], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        DRILL_SRC: src,
        LOG: log,
        SCEN_GROUP: group,
        STUB_FAIL_AT: failAt,
        STUB_KIND: kind,
        STUB_SLEEP_AT: sleepAt,
        STUB_SLEEP: "1",
      },
      ...processGuard(),
    }),
    { label: `scenario harness ${group} ${failAt} ${kind}` },
  );
  const logLines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { ...result, stderr: `${result.stderr}${result.stdout}`, dir, logLines, ran: logLines.filter((l) => l.startsWith("ran ")).map((l) => l.slice(4)) };
}

const BUNDLE_HARNESS = String.raw`
set -Eeuo pipefail
eval "$(awk '/^bundle_case\(\) \{/ {p=1} p {print} p && /^}/ {exit}' "$DRILL_SRC")"
make_fn="$1"; expect_fn="$2"; file="$3"; label="$4"
test_directory=/td
eval "$make_fn() { printf 'make %s\n' \"$make_fn\" >> \"$LOG\"; }"
eval "$expect_fn() { printf 'expect %s %s | %s\n' \"$expect_fn\" \"\$1\" \"\$2\" >> \"$LOG\"; [[ \"$EXPECT_FAIL\" == 0 ]]; }"
bundle_case "$make_fn" "$expect_fn" "$file" "$label"
printf 'after\n' >> "$LOG"
`;

/** The nine bundle_case rows of the script's table: scenario name, make function, expectation, file, label. */
function bundleRows() {
  const rows = [...readFileSync(drillPath, "utf8").matchAll(/^ {2}"\$1" \d (\S+) bundle_case (\S+) (\S+) (\S+) '([^']*)'$/gmu)];
  return rows.map(([, name, make, expectFn, file, label]) => ({ name, make, expectFn, file, label }));
}

function runBundleCase(row, { expectFails = false, src = drillPath } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-drill-2167-bundle-"));
  scratchDirs.push(dir);
  const harness = join(dir, "harness.sh");
  const log = join(dir, "log");
  writeFileSync(harness, BUNDLE_HARNESS);
  writeFileSync(log, "");
  const result = failOnProcessDeadline(
    spawnSync("bash", [harness, row.make, row.expectFn, row.file, row.label], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, DRILL_SRC: src, LOG: log, EXPECT_FAIL: expectFails ? "1" : "0" },
      ...processGuard(),
    }),
    { label: `bundle_case ${row.name}` },
  );
  return { ...result, logLines: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

/** What must hold for one bundle row; an empty list means it all does. */
function bundleProblems(row, ok, failing) {
  const problems = [];
  const wanted = row.name === "extra-object-accepted" ? "expect_restore_acceptance" : "expect_preflight_rejection";
  if (row.expectFn !== wanted) problems.push(`the table gives ${row.name} ${row.expectFn}, not ${wanted}`);
  const expects = ok.logLines.filter((l) => l.startsWith("expect "));
  if (ok.status !== 0) problems.push(`a passing bundle case exits ${ok.status}`);
  if (ok.logLines.filter((l) => l.startsWith("make ")).length !== 1) problems.push("the bundle is not made exactly once");
  if (expects.length !== 1) problems.push(`the expectation is called ${expects.length} times, not once`);
  else if (expects[0] !== `expect ${row.expectFn} /td/${row.file} | ${row.label}`) problems.push(`the expectation is called as "${expects[0]}"`);
  if (ok.logLines.findIndex((l) => l.startsWith("make ")) > ok.logLines.findIndex((l) => l.startsWith("expect "))) problems.push("the expectation runs before the bundle is made");
  if (failing.status === 0) problems.push("a failing expectation does not fail the scenario");
  if (failing.logLines.includes("after")) problems.push("the scenario went on past a failing expectation");
  return problems;
}

function listed(group) {
  const args = [drillPath, "--list-scenarios", ...(group ? ["--group", group] : [])];
  const result = spawnSync("bash", args, { encoding: "utf8", ...processGuard() });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.split("\n").filter(Boolean);
}

const startLine = (name) => `Orbit backup test: scenario ${name}: starting.`;
const endLine = (stderr, name) => stderr.match(new RegExp(`^Orbit backup test: scenario ${name}: passed in (\\d+) s\\.$`, "mu"));
const failLine = (stderr, name) => stderr.match(new RegExp(`^Orbit backup test: scenario ${name}: did not pass; ended after (\\d+) s \\(exit status (\\d+)\\)\\.$`, "mu"));
const summaryLine = (stderr) => stderr.match(/^Orbit backup test: passed(?: \(group (\d\/2)\))?, (\d+) scenarios: (.*)\.$/mu);

describe("each scenario prints a start line and an end line with whole seconds (#2167 point 8)", () => {
  it("names every scenario of the group on a start line, then an end line, in order, with the stub's time", () => {
    const names = listed("2/2");
    const slow = names[2];
    const result = runHarness({ group: "2/2", sleepAt: slow });
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stderr.split("\n");
    for (const [index, name] of names.entries()) {
      const start = lines.indexOf(startLine(name));
      expect(start, `start line of ${name}`).toBeGreaterThanOrEqual(0);
      const end = endLine(lines.slice(start + 1).join("\n"), name);
      expect(end, `end line of ${name}`).not.toBeNull();
      expect(lines.slice(start + 1).join("\n").indexOf(end[0]), "end comes after its start").toBeGreaterThanOrEqual(0);
      if (index > 0) expect(start, "scenarios run in table order").toBeGreaterThan(lines.indexOf(startLine(names[index - 1])));
      // whole seconds only, and the slow one took at least the 1 s it slept.
      expect(end[1]).toMatch(/^\d+$/u);
      if (name === slow) {
        expect(Number(end[1])).toBeGreaterThanOrEqual(1);
        expect(Number(end[1])).toBeLessThan(30);
      } else {
        expect(Number(end[1])).toBeLessThan(30);
      }
    }
    // A scenario's end line comes before the next one's start line.
    for (let i = 1; i < names.length; i += 1) {
      expect(lines.findIndex((l) => l.startsWith(`Orbit backup test: scenario ${names[i - 1]}: passed`))).toBeLessThan(lines.indexOf(startLine(names[i])));
    }
  });

  it("prints nothing for a scenario outside the group", () => {
    const result = runHarness({ group: "1/2" });
    expect(result.status, result.stderr).toBe(0);
    for (const name of listed("2/2")) expect(result.stderr).not.toContain(`scenario ${name}:`);
  });
});

describe("the summary names exactly what the run completed (#2167 point 9)", () => {
  it.each([["1/2"], ["2/2"], [""]])("group %j: the summary is the group's scenarios, in order, and the count is right", (group) => {
    const expected = listed(group);
    const result = runHarness({ group });
    expect(result.status, result.stderr).toBe(0);
    expect(result.ran).toEqual(expected);
    const summary = summaryLine(result.stderr);
    expect(summary, result.stderr).not.toBeNull();
    expect(summary[1]).toBe(group || undefined);
    expect(Number(summary[2])).toBe(expected.length);
    expect(summary[3].split(", ")).toEqual(expected);
    const other = group === "1/2" ? listed("2/2") : group === "2/2" ? listed("1/2") : [];
    for (const name of other) expect(summary[3].split(", ")).not.toContain(name);
  });

  it("claims the recovery-bundle import only when the import scenario ran", () => {
    const one = runHarness({ group: "1/2" });
    const two = runHarness({ group: "2/2" });
    expect(one.stderr).not.toContain("recovery-bundle import");
    expect(one.stderr).toContain("a real document uploaded through the app");
    expect(two.stderr).toContain("after the recovery-bundle import");
  });
});

/** What must be true after a scenario fails in the middle; an empty list means it all was. */
function failureProblems(result, group, failAt, mid) {
  const problems = [];
  const names = listed(group);
  const next = names[names.indexOf(failAt) + 1];
  if (result.status === 0) problems.push("exit status is 0");
  if (!result.stderr.includes(startLine(failAt))) problems.push("the failing scenario has no start line");
  const failed = failLine(result.stderr, failAt);
  if (failed === null) problems.push("no did-not-pass line naming the scenario and its seconds");
  else {
    if (Number(failed[1]) < 1) problems.push(`failing scenario's seconds are ${failed[1]}, below its 1 s sleep`);
    if (failed[2] === "0") problems.push("reported exit status is 0");
  }
  if (endLine(result.stderr, failAt)) problems.push("the failing scenario has a passed line");
  if (result.logLines.includes(`mid-after ${failAt}`)) problems.push(`the scenario went on past its failing ${mid}`);
  if (result.ran.includes(next)) problems.push(`the next scenario (${next}) ran`);
  if (result.stderr.includes(startLine(next))) problems.push("the next scenario printed a start line");
  if (summaryLine(result.stderr)) problems.push("a success summary was printed");
  if (!result.stderr.includes("teardown: complete.")) problems.push("the clean-up did not finish");
  if (!result.stderr.includes("stub: evidence collected")) problems.push("the clean-up did not collect evidence for a failed run");
  return problems;
}

const KINDS = [
  ["command", "a plain failing command"],
  ["pipeline", "a failing pipeline"],
  ["substitution", "a failing command substitution"],
];

describe("a failing scenario ends the run (#2167 point 8, #2167 teardown)", () => {
  for (const [group, failAt] of [["1/2", listed("1/2")[3]], ["2/2", listed("2/2")[1]]]) {
    it.each(KINDS)(`group ${group}, ${failAt}: %s in the middle stops the run, names the scenario with its seconds, and still cleans up`, (kind) => {
      const result = runHarness({ group, failAt, kind, sleepAt: failAt });
      expect(failureProblems(result, group, failAt, kind), result.stderr).toEqual([]);
      // The scenarios before it did pass and were printed as such.
      for (const name of listed(group).slice(0, listed(group).indexOf(failAt))) expect(endLine(result.stderr, name), name).not.toBeNull();
      // Nothing after it started, the end of the table included.
      const after = listed(group).slice(listed(group).indexOf(failAt) + 1);
      expect(result.ran.filter((name) => after.includes(name))).toEqual([]);
    });
  }

  it("still ends the run when the last scenario of the table is the one that fails", () => {
    const names = listed("");
    const failAt = names[names.length - 1];
    const result = runHarness({ failAt, kind: "pipeline", sleepAt: failAt });
    expect(result.status).not.toBe(0);
    expect(failLine(result.stderr, failAt)).not.toBeNull();
    expect(summaryLine(result.stderr)).toBeNull();
    expect(result.stderr).toContain("teardown: complete.");
  });

  describe("the checks catch a script that switches set -e off around the table", () => {
    const mutant = () => {
      const dir = mkdtempSync(join(tmpdir(), "orbit-drill-2167-mutant-"));
      scratchDirs.push(dir);
      const path = join(dir, "test-backup-restore.sh");
      copyFileSync(drillPath, path);
      const text = readFileSync(path, "utf8");
      expect(text).toMatch(/^scenario_table run_scenario$/mu);
      writeFileSync(path, text.replace(/^scenario_table run_scenario$/mu, "scenario_table run_scenario || true"));
      return path;
    };

    it.each(KINDS)("flags %s that goes unnoticed in the copy", (kind) => {
      const group = "1/2";
      const failAt = listed(group)[3];
      const result = runHarness({ group, failAt, kind, sleepAt: failAt, src: mutant() });
      const problems = failureProblems(result, group, failAt, kind);
      expect(problems.length, "the broken copy passed every check").toBeGreaterThan(0);
      expect(problems.join("; ")).toContain("went on past");
    });
  });
});

describe("bundle_case calls its expectation on its bundle (#2167 point 3)", () => {
  const rows = bundleRows();

  it("finds the ten bundle rows of the table, nine rejections and one acceptance", () => {
    expect(rows).toHaveLength(10);
    expect(rows.filter((r) => r.expectFn === "expect_restore_acceptance").map((r) => r.name)).toEqual(["extra-object-accepted"]);
  });

  it.each(bundleRows().map((r) => [r.name, r]))("%s: makes its bundle, calls its expectation once on it, and a failing expectation fails the scenario", (_name, row) => {
    expect(bundleProblems(row, runBundleCase(row), runBundleCase(row, { expectFails: true }))).toEqual([]);
  });

  it("flags a copy of the script whose bundle_case no longer calls the expectation", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-drill-2167-nocall-"));
    scratchDirs.push(dir);
    const path = join(dir, "test-backup-restore.sh");
    const text = readFileSync(drillPath, "utf8");
    expect(text).toContain('  "$2" "$test_directory/$3" "$4"\n');
    writeFileSync(path, text.replace('  "$2" "$test_directory/$3" "$4"\n', "  :\n"));
    const row = rows[0];
    const problems = bundleProblems(row, runBundleCase(row, { src: path }), runBundleCase(row, { expectFails: true, src: path }));
    expect(problems.join("; ")).toContain("not once");
    expect(problems.join("; ")).toContain("does not fail the scenario");
  });
});
