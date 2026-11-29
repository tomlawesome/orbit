// scripts/install.sh --plain --update: a one-time clean-up of old undo copies
// (#1834 slice 5). Written from the specification alone (issue #1834, "One-time
// prune of old copies" and "Never touched", and owner decision 10a,
// 2026-11-14: "when we ask the user for a loud yes, we must be abundantly
// clear it CANNOT be undone"), before the change.
//
// The specification:
//  - earlier releases left dated folders in orbit-install-backups/ holding
//    full .env-orbit copies (which can hold secrets) and other undo copies;
//    an update lists each on stderr with its path, date and size, never silently;
//  - a folder qualifies only when it holds nothing but the names the
//    installer and repair.sh write there: .env-orbit, docker-compose.mail.yml
//    (repair.sh's overlay copy), .orbit-smtp-undo and .env-orbit.smtp-copy.tmp.
//    Anything else, a symlink or a sub-folder: listed as "not removed", left alone.
//    The current run's own folder, and a folder named by the live step record
//    (.orbit-smtp-retirement) or a live marker, is never offered;
//  - with a terminal: after the list, one prompt, preceded by a plain
//    statement that removal is permanent and CANNOT be undone. Only an exact
//    "yes" removes, one line per folder; Enter, EOF or anything else is no;
//  - no terminal: list only, remove nothing, one line on how to remove them
//    (re-run interactively, or --remove-old-undo-copies);
//  - --remove-old-undo-copies removes without asking, still lists them and
//    still states that it CANNOT be undone;
//  - never touched: moved/, engine/, originals/, recovery bundles, backup.sh
//    archives, anything outside orbit-install-backups;
//  - nothing to prune: no output; the update's result and exit code are unchanged.
//
// A terminal is simulated with runInstallOnTerminal (util-linux `script`, a
// real pty), as in install.backups.test.mjs; stdout and stderr arrive merged
// there. An answer is typed once the CANNOT line appears; EOF is Ctrl-D (\x04)
// at the start of a line.
//
// Review fixes (code at 8b8c8f65): operators update with ./update.sh, which
// passes no arguments, so ORBIT_REMOVE_OLD_UNDO_COPIES=yes (exactly "yes")
// acts as the flag and the hint names it, never scripts/install.sh; the
// prompt needs both /dev/tty and a terminal on stderr; the answer read is
// bounded; ORBIT_CONFIGURE_PROMPTS=machine is unattended; a symlinked
// orbit-install-backups is never followed; a failed removal says it could
// not be fully removed, never "kept"; the prompt follows the CANNOT line and
// carries a [y/N]-style marker. Unattended runs go through `setsid -w`, with
// no controlling terminal, so they prove unattended behaviour even when the
// suite runs from a developer's terminal.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";
import {
  baseEnvironment,
  copyInstalledFolder,
  installScript,
  makeFakeBin,
  makePreprovisionedDeployment,
  makeTarget,
  readOptional,
  recognisedVolume,
  runInstallOnTerminal,
} from "./install-test-support.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS * 2, hookTimeout: PROCESS_TEST_TIMEOUT_MS * 2 });

const FLAG = "--remove-old-undo-copies";
const ENV_FORM = "ORBIT_REMOVE_OLD_UNDO_COPIES";
const HINT = `${ENV_FORM}=yes ./update.sh`;
const NO_DEFAULT_MARKER = /\[(?:y|yes)\/(?:N|No|NO)\]/u;

/** runInstall, but under `setsid -w`: no controlling terminal, so /dev/tty cannot be opened, wherever the suite runs. */
function runDetached(targetDir, envOverrides = {}, args = []) {
  const binDir = makeFakeBin();
  const logDir = mkdtempSync(join(tmpdir(), "orbit-install-log-"));
  const result = failOnProcessDeadline(
    spawnSync("setsid", ["-w", "bash", installScript, ...args], {
      cwd: targetDir,
      encoding: "utf8",
      env: { ...baseEnvironment(binDir, logDir), ...envOverrides },
      ...processGuard(),
    }),
    { label: "runDetached" },
  );
  return { ...result, calls: readOptional(join(logDir, "calls.log")) };
}
const FAKE_PASSWORD = "TEST-NOT-A-REAL-PASSWORD";
const FULL_ENV_COPY = ["APP_URL=https://orbit.example.test", "SMTP_HOST=smtp.example.test", `SMTP_PASSWORD=${FAKE_PASSWORD}`, ""].join("\n");

/** Folders an earlier release left, holding only known undo-copy names: these qualify. */
const QUALIFYING = {
  "20250102T030405Z": { ".env-orbit": FULL_ENV_COPY },
  "20250203T040506Z-repair": { ".env-orbit": "SMTP_HOST=smtp.example.test\n", "docker-compose.mail.yml": "services: {}\n" },
  "20250304T050607Z-2": { ".env-orbit.smtp-copy.tmp": "SMTP_HOST=smtp.example.test\n" },
};
const ISO_DATE = { "20250102T030405Z": "2025-01-02", "20250203T040506Z-repair": "2025-02-03", "20250304T050607Z-2": "2025-03-04" };
/** Dated folders that hold something else: listed as not removed, left alone. */
const OTHER_FILE = "20250405T060708Z";
const SUB_FOLDER = "20250506T070809Z";
const SYMLINKED = "20250607T080910Z";
const NOT_QUALIFYING = [OTHER_FILE, SUB_FOLDER, SYMLINKED];
/** Never touched, whatever they hold. */
const QUARANTINE = { "20250708T091011Z": "moved", "20250809T101112Z": "engine", "20250910T111213Z": "originals" };

const backups = (targetDir) => join(targetDir, "orbit-install-backups");
const stampTime = (name) => {
  const [, y, mo, d, h, mi, s] = name.match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/u);
  return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
};
const writeFolder = (dir, files) => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, { mode: 0o600 });
};

/** A real plain install, made once for the file (#1861) and copied per test: the tests only need it as their starting state. */
let installedTemplate;
beforeAll(() => {
  installedTemplate = makeTarget();
  makePreprovisionedDeployment(installedTemplate);
  const installed = runDetached(installedTemplate, {}, ["--plain", "--install"]);
  expect(installed.status, installed.stderr + installed.stdout).toBe(0);
});

/** A deployment made by a real plain install, ready to be updated. */
function installedFolder() {
  return copyInstalledFolder(installedTemplate);
}

/** What earlier releases and the operator left: every case the clean-up must sort. */
function withOldCopies(targetDir) {
  const root = backups(targetDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const [name, files] of Object.entries(QUALIFYING)) writeFolder(join(root, name), files);
  writeFolder(join(root, OTHER_FILE), { ".env-orbit": FULL_ENV_COPY, "notes.txt": "the operator's own note\n" });
  writeFolder(join(root, SUB_FOLDER), { ".env-orbit": FULL_ENV_COPY });
  writeFolder(join(root, SUB_FOLDER, "keep"), { "file.txt": "kept\n" });
  mkdirSync(join(root, SYMLINKED), { mode: 0o700 });
  symlinkSync(join(targetDir, ".env-orbit"), join(root, SYMLINKED, ".env-orbit"));
  for (const [name, sub] of Object.entries(QUARANTINE)) writeFolder(join(root, name, sub), { ".env-orbit": FULL_ENV_COPY });
  // An operator's recovery bundle and a backup.sh archive, inside and outside the folder.
  writeFolder(join(root, "operator-recovery"), { "recovery-bundle.orbkek": "bundle\n" });
  writeFileSync(join(root, "orbit-backup-20250101T000000Z.tar"), "archive\n", { mode: 0o600 });
  writeFileSync(join(targetDir, "orbit-backup-20250101T000000Z.tar"), "archive\n", { mode: 0o600 });
  // A dated folder outside orbit-install-backups holding only a known name.
  writeFolder(join(targetDir, "20250102T030405Z"), { ".env-orbit": FULL_ENV_COPY });
  for (const name of [...Object.keys(QUALIFYING), ...NOT_QUALIFYING, ...Object.keys(QUARANTINE)]) {
    const when = stampTime(name);
    for (const path of [join(root, name), ...Object.keys(QUALIFYING[name] ?? {}).map((file) => join(root, name, file))]) utimesSync(path, when, when);
  }
  return targetDir;
}

/** The pre-#1629 SMTP block, as install.update-retire-smtp.test.mjs writes it: a retirement is due. */
function withSmtpLines(targetDir) {
  const envPath = join(targetDir, ".env-orbit");
  const block = [
    "COMPOSE_FILE=docker-compose.yml:docker-compose.mail.yml",
    "SMTP_HOST=smtp.example.test",
    "SMTP_PORT=587",
    "SMTP_SECURITY=starttls",
    "SMTP_USER=orbit@example.test",
    "SMTP_PASSWORD_FILE=/run/orbit-secrets/orbit-smtp-password",
    "SMTP_FROM=Orbit <orbit@example.test>",
    "",
  ];
  writeFileSync(envPath, `${readFileSync(envPath, "utf8")}${block.join("\n")}`, { mode: 0o600 });
  writeFileSync(join(targetDir, ".orbit-secrets", "smtp-password"), FAKE_PASSWORD, { mode: 0o600 });
  return targetDir;
}

/** Everything the clean-up must leave as it was, as one comparable string. */
const untouched = (targetDir) =>
  spawnSync(
    "bash",
    [
      "-c",
      'find "$@" -printf "%p %y %m %l\\n" | LC_ALL=C sort; find "$@" -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum',
      "untouched",
      ...[...NOT_QUALIFYING, ...Object.keys(QUARANTINE), "operator-recovery", "orbit-backup-20250101T000000Z.tar"].map((name) => join(backups(targetDir), name)),
      join(targetDir, "orbit-backup-20250101T000000Z.tar"),
      join(targetDir, "20250102T030405Z"),
    ],
    { encoding: "utf8" },
  ).stdout;

const updateEnv = (extra = {}) => {
  const own = recognisedVolume("orbit");
  return { FAKE_VOLUMES: own.volume, FAKE_PS: JSON.stringify(own.ps), FAKE_CONTAINER_IMAGES: JSON.stringify(own.images), ...extra };
};
const update = (targetDir, args = [], extra = {}) => runDetached(targetDir, updateEnv(extra), ["--plain", "--update", ...args]);
/** On a pty; `shellArgs` are appended to the command line as written (a redirection included). */
const updateOnTerminal = (targetDir, answer, extra = {}, shellArgs = []) =>
  runInstallOnTerminal(targetDir, updateEnv(extra), answer === undefined ? [] : [{ after: "CANNOT", input: answer }], ["--plain", "--update", ...shellArgs]);

const lines = (text) => text.replace(/\r/gu, "").split("\n");
const mentioning = (text, name) => lines(text).filter((entry) => entry.includes(`orbit-install-backups/${name}`));
const removedLines = (text, name) => mentioning(text, name).filter((entry) => /removed/iu.test(entry) && !/not removed/iu.test(entry));
const cannotLines = (text) => lines(text).filter((entry) => entry.includes("CANNOT") && /undone/iu.test(entry));
const resultBlock = (text) => text.replace(/\r/gu, "").slice(text.replace(/\r/gu, "").lastIndexOf("Orbit is ready."));
const SIZE = /\b\d+(?:[.,]\d+)?\s?(?:B|bytes?|K|KB|KiB|M|MB|MiB)\b/u;

function expectListed(text) {
  for (const name of Object.keys(QUALIFYING)) {
    const listed = mentioning(text, name);
    expect(listed, `${name} is listed`).not.toEqual([]);
    expect(listed.some((entry) => entry.includes(ISO_DATE[name]) && SIZE.test(entry)), `${name} is listed with its date and size: ${listed.join(" | ")}`).toBe(true);
  }
}
function expectNotRemovedListed(text) {
  for (const name of NOT_QUALIFYING) {
    expect(mentioning(text, name).some((entry) => /not removed/iu.test(entry)), `${name} is listed as not removed`).toBe(true);
  }
}
const qualifyingLeft = (targetDir) => Object.keys(QUALIFYING).filter((name) => existsSync(join(backups(targetDir), name)));

describe("install.sh --plain --update: old undo copies, unattended (#1834 slice 5)", () => {
  it("lists each qualifying folder on stderr with its path, date and size, and removes nothing", () => {
    const targetDir = withOldCopies(installedFolder());
    const before = untouched(targetDir);
    const result = update(targetDir);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expectListed(result.stderr);
    expect(qualifyingLeft(targetDir)).toEqual(Object.keys(QUALIFYING));
    expect(readFileSync(join(backups(targetDir), "20250102T030405Z", ".env-orbit"), "utf8")).toBe(FULL_ENV_COPY);
    expect(untouched(targetDir)).toBe(before);
  });

  it(`prints exactly one line saying how to remove them: re-run interactively, or ${HINT}; never scripts/install.sh`, () => {
    const targetDir = withOldCopies(installedFolder());
    const result = update(targetDir);
    const how = lines(result.stderr).filter((entry) => entry.includes(HINT));
    expect(how).toHaveLength(1);
    expect(how[0]).toMatch(/interactiv|terminal/iu);
    expect(lines(result.stderr).filter((entry) => entry.includes("scripts/install.sh"))).toEqual([]);
    for (const name of Object.keys(QUALIFYING)) expect(removedLines(result.stderr, name)).toEqual([]);
  });

  it("lists a folder holding another file, a sub-folder or a symlink as not removed", () => {
    const targetDir = withOldCopies(installedFolder());
    const result = update(targetDir);
    expectNotRemovedListed(result.stderr);
  });

  it("lists a lone dated folder that does not qualify as not removed, with its path, and leaves it", () => {
    const targetDir = installedFolder();
    const lone = join(backups(targetDir), OTHER_FILE);
    writeFolder(lone, { ".env-orbit": FULL_ENV_COPY, "notes.txt": "the operator's own note\n" });
    const result = update(targetDir);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const listed = mentioning(result.stderr, OTHER_FILE);
    expect(listed.some((entry) => /not removed/iu.test(entry)), `listed as not removed: ${listed.join(" | ")}`).toBe(true);
    expect(removedLines(result.stderr, OTHER_FILE)).toEqual([]);
    expect(readFileSync(join(lone, ".env-orbit"), "utf8")).toBe(FULL_ENV_COPY);
    expect(readFileSync(join(lone, "notes.txt"), "utf8")).toBe("the operator's own note\n");
  });

  it("leaves the update's result and exit code as an update without old copies has them", () => {
    const plainDir = installedFolder();
    const copiesDir = withOldCopies(installedFolder());
    const plain = update(plainDir);
    const withCopies = update(copiesDir);
    expect(plain.status, plain.stderr + plain.stdout).toBe(0);
    expect(withCopies.status, withCopies.stderr + withCopies.stdout).toBe(plain.status);
    // #1985: each update's result names the backup it took first, so the two blocks differ in that path (a different
    // folder and time). Each run names its own existing backup file; with that path set aside the blocks are the same.
    const sentence = /^(The backup taken before this update is )(.+?)(\. Keep it until you are sure the new version is right; it is an ordinary Orbit backup\.)$/mu;
    for (const [result, dir] of [[plain, plainDir], [withCopies, copiesDir]]) {
      const named = sentence.exec(resultBlock(result.stdout));
      expect(named, resultBlock(result.stdout)).not.toBeNull();
      expect(named[2]).toMatch(/\/backups\/orbit-\d{8}-\d{6}\.tar$/u);
      expect(existsSync(named[2]), named[2]).toBe(true);
      expect(readdirSync(join(dir, "backups")).map((name) => join(dir, "backups", name))).toContain(named[2]);
    }
    expect(resultBlock(withCopies.stdout).replace(sentence, "$1<backup>$3")).toBe(resultBlock(plain.stdout).replace(sentence, "$1<backup>$3"));
    expectListed(withCopies.stderr);
  });
});

describe("install.sh --plain --update: old undo copies, on a terminal (#1834 slice 5)", () => {
  it('after the list, says plainly it CANNOT be undone, and an exact "yes" removes exactly the qualifying folders, one line each', async () => {
    const targetDir = withOldCopies(installedFolder());
    const before = untouched(targetDir);
    const result = await updateOnTerminal(targetDir, "yes\r");
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const output = result.stdout.replace(/\r/gu, "");
    expectListed(output);
    expect(cannotLines(output).length).toBeGreaterThanOrEqual(1);
    expect(output).toMatch(/permanent/iu);
    const cannotAt = output.indexOf(cannotLines(output)[0]);
    for (const name of Object.keys(QUALIFYING)) expect(output.indexOf(`orbit-install-backups/${name}`)).toBeLessThan(cannotAt);
    const markerAt = output.search(NO_DEFAULT_MARKER);
    expect(markerAt, "the prompt carries a [y/N]-style marker").toBeGreaterThan(-1);
    expect(markerAt, "the prompt comes after the CANNOT line").toBeGreaterThan(cannotAt + cannotLines(output)[0].length);
    expect(result.promptedInteractions).toBe(1);
    expect(qualifyingLeft(targetDir)).toEqual([]);
    for (const name of Object.keys(QUALIFYING)) expect(removedLines(output, name), `one removal line for ${name}`).toHaveLength(1);
    for (const name of NOT_QUALIFYING) expect(removedLines(output, name)).toEqual([]);
    expect(untouched(targetDir)).toBe(before);
    expect(resultBlock(output)).toContain("Orbit is ready.");
  });

  for (const [label, answer] of [
    ["Enter (the default)", "\r"],
    ["EOF", "\x04"],
    ['"y"', "y\r"],
    ['"YES"', "YES\r"],
    ['"no"', "no\r"],
    ['" yes"', " yes\r"],
    ['"yes please"', "yes please\r"],
    ['"yeas"', "yeas\r"],
    ['"yes" followed by 9,997 more characters (a 10,000-character line)', `yes${"x".repeat(9997)}\r`],
  ]) {
    it(`${label} means no: the prompt is shown, nothing is removed, and the update still succeeds`, async () => {
      const targetDir = withOldCopies(installedFolder());
      const before = untouched(targetDir);
      const result = await updateOnTerminal(targetDir, answer);
      expect(result.status, result.stderr + result.stdout).toBe(0);
      const output = result.stdout.replace(/\r/gu, "");
      expect(cannotLines(output).length).toBeGreaterThanOrEqual(1);
      expect(result.promptedInteractions).toBe(1);
      expect(qualifyingLeft(targetDir)).toEqual(Object.keys(QUALIFYING));
      for (const name of Object.keys(QUALIFYING)) expect(removedLines(output, name)).toEqual([]);
      expect(untouched(targetDir)).toBe(before);
    });
  }
});

/*
 * A key the reader loses at a timeout must not change the answer (#1967).
 * bash's `read -t` can store a byte and still return a status above 128; the
 * installer's reader threw such a byte away, so " yes" or "yeas" could reach
 * the prompt as the exact "yes". BASH_ENV loads a `read` function that
 * shadows the builtin: on keystroke read number SHIM_CALL (those with -s and
 * -t) it does the real read and then returns 142 although the byte was
 * stored. No timing is involved.
 */
const READ_SHIM = `
__shim_calls=0
read() {
  local __shim_arg __shim_s=0 __shim_t=0 __shim_status=0
  for __shim_arg in "$@"; do
    [[ "$__shim_arg" == -t ]] && __shim_t=1
    [[ "$__shim_arg" == -*s* ]] && __shim_s=1
  done
  if ((__shim_s == 0 || __shim_t == 0)); then builtin read "$@"; return; fi
  __shim_calls=$((__shim_calls + 1))
  if ((__shim_calls != SHIM_CALL)); then builtin read "$@"; return; fi
  builtin read "$@" || __shim_status=$?
  ((__shim_status == 0)) || return "$__shim_status"
  return 142
}
`;
const readShimFile = join(mkdtempSync(join(tmpdir(), "orbit-read-shim-")), "shim.bash");
writeFileSync(readShimFile, READ_SHIM);

describe("install.sh --plain --update: the prune answer when the reader gets a byte with status 142 (#1967)", () => {
  for (const [label, answer, call] of [
    ['" yes" with the space coming back 142 (a drop would leave "yes")', " yes\r", 1],
    ['"yeas" with the "a" coming back 142 (a drop would leave "yes")', "yeas\r", 3],
    ['"yees" with the first "e" coming back 142 (a drop would leave "yes")', "yees\r", 2],
  ]) {
    it(`${label}: still means no, nothing is removed`, async () => {
      const targetDir = withOldCopies(installedFolder());
      const before = untouched(targetDir);
      const result = await updateOnTerminal(targetDir, answer, { BASH_ENV: readShimFile, SHIM_CALL: String(call) });
      expect(result.status).toBe(0);
      expect(result.promptedInteractions).toBe(1);
      expect(qualifyingLeft(targetDir)).toEqual(Object.keys(QUALIFYING));
      for (const name of Object.keys(QUALIFYING)) expect(removedLines(result.stdout.replace(/\r/gu, ""), name)).toEqual([]);
      expect(untouched(targetDir)).toBe(before);
    });
  }

  it('an exact "yes" still removes when its "y" comes back with status 142: the key is kept, not lost', async () => {
    const targetDir = withOldCopies(installedFolder());
    const result = await updateOnTerminal(targetDir, "yes\r", { BASH_ENV: readShimFile, SHIM_CALL: "1" });
    expect(result.status).toBe(0);
    expect(result.promptedInteractions).toBe(1);
    expect(qualifyingLeft(targetDir)).toEqual([]);
  });
});

describe("install.sh --plain --update: a terminal that does not make the run interactive (#1834 slice 5 review)", () => {
  it("stderr sent to a file on a pty: list and hint only, no prompt, no wait, nothing removed", async () => {
    const targetDir = withOldCopies(installedFolder());
    const errFile = join(mkdtempSync(join(tmpdir(), "orbit-prune-stderr-")), "stderr.log");
    const before = untouched(targetDir);
    const result = await updateOnTerminal(targetDir, "yes\r", {}, [`2>${errFile}`]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const stderr = readOptional(errFile).replace(/\r/gu, "");
    expectListed(stderr);
    expect(lines(stderr).filter((entry) => entry.includes(HINT))).toHaveLength(1);
    expect(`${stderr}\n${result.stdout}`).not.toMatch(NO_DEFAULT_MARKER);
    expect(result.promptedInteractions).toBe(0);
    expect(qualifyingLeft(targetDir)).toEqual(Object.keys(QUALIFYING));
    expect(untouched(targetDir)).toBe(before);
  });

  it("ORBIT_CONFIGURE_PROMPTS=machine on a terminal: unattended, list and hint only, nothing removed", async () => {
    const targetDir = withOldCopies(installedFolder());
    const result = await updateOnTerminal(targetDir, "yes\r", { ORBIT_CONFIGURE_PROMPTS: "machine" });
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const output = result.stdout.replace(/\r/gu, "");
    expectListed(output);
    expect(lines(output).filter((entry) => entry.includes(HINT))).toHaveLength(1);
    expect(output).not.toMatch(NO_DEFAULT_MARKER);
    expect(qualifyingLeft(targetDir)).toEqual(Object.keys(QUALIFYING));
  });
});

describe("install.sh --plain --update: what typing at the prune prompt does (#1834 slice 5 follow-up review)", () => {
  it("in --plain mode the typed answer is visible: the characters appear after the prompt", async () => {
    const targetDir = withOldCopies(installedFolder());
    const result = await updateOnTerminal(targetDir, "nope\r");
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const output = result.stdout.replace(/\r/gu, "");
    const markerAt = output.search(NO_DEFAULT_MARKER);
    expect(markerAt).toBeGreaterThan(-1);
    expect(output.slice(0, markerAt)).not.toContain("nope");
    expect(output.slice(markerAt), "the typed answer is echoed after the prompt").toContain("nope");
    expect(qualifyingLeft(targetDir)).toEqual(Object.keys(QUALIFYING));
  });

  it("typing past the 16-character cap leaves nothing in the terminal's input once install.sh exits, and still means no", async () => {
    const targetDir = withOldCopies(installedFolder());
    const result = await updateOnTerminal(targetDir, "yes please remove them\r", {}, [
      '; read -r -t 1 leftover; printf "LEFTOVER=[%s]\\n" "$leftover"',
    ]);
    const output = result.stdout.replace(/\r/gu, "");
    expect(result.promptedInteractions).toBe(1);
    expect(resultBlock(output)).toContain("Orbit is ready.");
    expect(output).toMatch(/^LEFTOVER=\[.*\]$/mu);
    expect(output.match(/^LEFTOVER=\[(.*)\]$/mu)?.[1]).toBe("");
    expect(qualifyingLeft(targetDir)).toEqual(Object.keys(QUALIFYING));
  });
});

describe(`install.sh --plain --update with ${ENV_FORM} (#1834 slice 5 review)`, () => {
  it(`${ENV_FORM}=yes acts exactly as ${FLAG}: lists, states CANNOT, removes exactly the qualifying folders`, () => {
    const targetDir = withOldCopies(installedFolder());
    const before = untouched(targetDir);
    const result = update(targetDir, [], { [ENV_FORM]: "yes" });
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expectListed(result.stderr);
    expect(cannotLines(result.stderr).length).toBeGreaterThanOrEqual(1);
    expect(qualifyingLeft(targetDir)).toEqual([]);
    for (const name of Object.keys(QUALIFYING)) expect(removedLines(result.stderr, name)).toHaveLength(1);
    expectNotRemovedListed(result.stderr);
    expect(untouched(targetDir)).toBe(before);
    expect(lines(result.stderr).filter((entry) => entry.includes(HINT))).toEqual([]);
  });

  for (const value of ["YES", "1", "true", "y", " yes", ""]) {
    it(`${ENV_FORM}=${JSON.stringify(value)} is ignored: list and hint only, nothing removed`, () => {
      const targetDir = withOldCopies(installedFolder());
      const result = update(targetDir, [], { [ENV_FORM]: value });
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expectListed(result.stderr);
      expect(lines(result.stderr).filter((entry) => entry.includes(HINT))).toHaveLength(1);
      expect(qualifyingLeft(targetDir)).toEqual(Object.keys(QUALIFYING));
    });
  }
});

describe("install.sh --plain --update: removal edge cases (#1834 slice 5 review)", () => {
  it("never follows a symlinked orbit-install-backups: nothing listed from it (or it says skipped), its target untouched", () => {
    const targetDir = installedFolder();
    const elsewhere = mkdtempSync(join(tmpdir(), "orbit-prune-elsewhere-"));
    for (const [name, files] of Object.entries(QUALIFYING)) writeFolder(join(elsewhere, name), files);
    symlinkSync(elsewhere, backups(targetDir));
    const snap = () =>
      spawnSync("bash", ["-c", 'cd "$1" && find . -printf "%p %y %m\\n" | LC_ALL=C sort && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum', "snap", elsewhere], {
        encoding: "utf8",
      }).stdout;
    const before = snap();
    const result = update(targetDir, [FLAG], { [ENV_FORM]: "yes" });
    expect(snap()).toBe(before);
    for (const name of Object.keys(QUALIFYING)) {
      expect(removedLines(result.stderr, name)).toEqual([]);
      for (const entry of lines(result.stderr).filter((text) => text.includes(name))) expect(entry).toMatch(/skipped/iu);
    }
  });

  it('a removal that fails: the update still exits 0, and the line says the folder could not be fully removed, never "kept"', () => {
    const targetDir = installedFolder();
    const stuck = join(backups(targetDir), "20250102T030405Z");
    writeFolder(stuck, QUALIFYING["20250102T030405Z"]);
    // Its own folder cannot be written, so its file cannot be deleted.
    chmodSync(stuck, 0o500);
    try {
      const result = update(targetDir, [FLAG]);
      expect(result.status, result.stderr + result.stdout).toBe(0);
      const said = mentioning(result.stderr, "20250102T030405Z").filter((entry) => /could not be fully removed/iu.test(entry));
      expect(said, mentioning(result.stderr, "20250102T030405Z").join(" | ")).toHaveLength(1);
      expect(said[0]).not.toMatch(/\bkept\b/iu);
      expect(removedLines(result.stderr, "20250102T030405Z").filter((entry) => !/could not/iu.test(entry))).toEqual([]);
      expect(resultBlock(result.stdout)).toContain("Orbit is ready.");
    } finally {
      chmodSync(stuck, 0o700);
    }
  });
});

describe(`install.sh --plain --update ${FLAG} (#1834 slice 5)`, () => {
  it("removes the qualifying folders without asking, still lists them, and still states it CANNOT be undone", () => {
    const targetDir = withOldCopies(installedFolder());
    const before = untouched(targetDir);
    const result = update(targetDir, [FLAG]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expectListed(result.stderr);
    expect(cannotLines(result.stderr).length).toBeGreaterThanOrEqual(1);
    expect(qualifyingLeft(targetDir)).toEqual([]);
    for (const name of Object.keys(QUALIFYING)) expect(removedLines(result.stderr, name)).toHaveLength(1);
    expectNotRemovedListed(result.stderr);
    expect(untouched(targetDir)).toBe(before);
    expect(resultBlock(result.stdout)).toContain("Orbit is ready.");
  });

  it("never offers a folder named by a live step record (.orbit-smtp-retirement)", () => {
    const targetDir = withOldCopies(installedFolder());
    const live = "20251011T121314Z";
    writeFolder(join(backups(targetDir), live), { ".env-orbit": "SMTP_HOST=smtp.example.test\n", ".orbit-smtp-undo": `copy=orbit-install-backups/${live}\n` });
    writeFileSync(join(targetDir, ".orbit-smtp-retirement"), `step=backed-up\ncopy=orbit-install-backups/${live}\n`, { mode: 0o600 });
    // No status command (an older image): the retirement waits, its record stays live.
    const result = update(targetDir, [FLAG]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(qualifyingLeft(targetDir)).toEqual([]);
    expect(existsSync(join(backups(targetDir), live, ".env-orbit"))).toBe(true);
    expect(removedLines(result.stderr, live)).toEqual([]);
  });

  it("never offers a marked undo copy while its retirement is still due", () => {
    const targetDir = withOldCopies(installedFolder());
    const marked = "20251112T131415Z";
    writeFolder(join(backups(targetDir), marked), { ".env-orbit": "SMTP_HOST=smtp.example.test\n", ".orbit-smtp-undo": `copy=orbit-install-backups/${marked}\n` });
    withSmtpLines(targetDir);
    const result = update(targetDir, [FLAG]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(qualifyingLeft(targetDir)).toEqual([]);
    expect(existsSync(join(backups(targetDir), marked, ".env-orbit"))).toBe(true);
    expect(removedLines(result.stderr, marked)).toEqual([]);
  });

  it("never offers the current run's own undo copy", () => {
    const targetDir = withOldCopies(installedFolder());
    withSmtpLines(targetDir);
    // The retirement runs, but mail sending is not confirmed afterwards: this run's copy is kept.
    const result = update(targetDir, [FLAG], {
      FAKE_MAIL_SENDING_STATUS: "mail-sending source=imported imported-from-environment=true",
      FAKE_MAIL_SENDING_STATUS_AFTER_SECRET_GONE: "mail-sending source=none imported-from-environment=false",
    });
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(qualifyingLeft(targetDir)).toEqual([]);
    const record = readFileSync(join(targetDir, ".orbit-smtp-retirement"), "utf8");
    const own = record.match(/^copy=orbit-install-backups\/(\S+)$/mu)?.[1];
    expect(own).toBeDefined();
    expect(existsSync(join(backups(targetDir), own, ".env-orbit"))).toBe(true);
    expect(removedLines(result.stderr, own)).toEqual([]);
  });
});

describe("install.sh --plain --update: nothing to prune (#1834 slice 5)", () => {
  const quiet = (text) =>
    lines(text).filter((entry) => entry.includes("orbit-install-backups") || entry.includes(FLAG) || entry.includes("CANNOT"));

  it("prints nothing about old copies when there is no orbit-install-backups folder, with or without the flag", () => {
    const targetDir = installedFolder();
    for (const args of [[], [FLAG]]) {
      const result = update(targetDir, args);
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(quiet(result.stderr)).toEqual([]);
      expect(quiet(result.stdout)).toEqual([]);
    }
  });

  it("prints nothing when orbit-install-backups is empty, and leaves it", () => {
    const targetDir = installedFolder();
    mkdirSync(backups(targetDir), { mode: 0o700 });
    const result = update(targetDir, [FLAG]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(quiet(result.stderr)).toEqual([]);
    expect(existsSync(backups(targetDir))).toBe(true);
  });
});
