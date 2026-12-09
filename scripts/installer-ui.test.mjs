import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { PTY_DEADLINE_MS, PTY_TEST_TIMEOUT_MS, failOnPtyDeadline, ptyWatchdog } from "./pty-deadline.mjs";
import { PROCESS_TEST_TIMEOUT_MS, failOnProcessDeadline, processGuard } from "./process-budget.mjs";
import { nextTurn } from "./test-wait.mjs";

// Tests here run installer-ui.sh under bash, most through a pty; a spawn
// that takes tens of milliseconds quiet takes seconds on a starved core
// (#698). Budget and reasoning: scripts/process-budget.mjs.
vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

const helper = fileURLToPath(new URL("./installer-ui.sh", import.meta.url));

/*
 * Interrupting a prompt: why both these tests use runPtyInterrupted.
 *
 * Both assert that a prompt interrupted by SIGTERM restores the terminal,
 * and both spent a long time failing on GH Actions with 143 - killed by an
 * uncaught TERM. Every fix attempted (#284) treated that as a timing race
 * against trap installation: a wall-clock sleep, then polling SigCgt in
 * /proc (never observable on the runner), then waiting for the prompt to
 * appear in a pty transcript.
 *
 * Timing was never the cause. Proved by experiment (#510): a sixty-second
 * gap between the prompt appearing and the kill still produced 143, and did
 * so every time rather than intermittently. A timing bug gets better with
 * slack; this got worse, which is the tell.
 *
 * The cause is stdin. runPty passes an `input` string to spawnSync, which
 * closes stdin as soon as it is written; under `script` that closes the pty
 * master, the widget's read returns EOF immediately, and it leaves through
 * its read-error path - restoring the caller's traps on the way out. TERM is
 * back at its default disposition before the signal ever arrives. The widget
 * was never waiting, so the test was never testing interruption.
 *
 * runPtyInterrupted leaves stdin open for the life of the child, so the
 * widget genuinely blocks with its trap still installed when the signal
 * lands, and it signals the inner shell's own pid rather than `script`.
 *
 * The marker still has to postdate the trap, and getting it wrong is silent.
 * installer_ui_read_value traps at installer-ui.sh:471 and writes the prompt
 * at :472, so "Value: " is safe. installer_ui_select prints its HEADER at
 * :371, well before its trap at :385, and only renders the menu at :387 - so
 * waiting for "Choose" killed too early and reproduced the original 143
 * exactly. Its menu options are the first output that postdates the trap,
 * which is why that one waits for "1) Install".
 */

function runHelper(modeArgs = [], env = {}) {
  return failOnProcessDeadline(spawnSync(
    "bash",
    [
      "-c",
      'source "$1"; installer_ui_init "${@:2}"; installer_ui_emit bootstrap installer starting initial begin 3',
      "installer-ui-test",
      helper,
      ...modeArgs,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, TERM: "xterm", ...env },
      ...processGuard(),
    },
  ), { label: "runHelper" });
}

/*
 * runHelper's pty twin: the same one-shot emit, with stdout on a real terminal
 * so the colour and simulation decisions are made the way an operator's
 * terminal makes them.
 *
 * `bash -c` inside the command, rather than letting `script` run the body
 * itself. script(1) runs its -c argument with $SHELL and falls back to /bin/sh
 * when that is unset, and this body is bash -- `source`, and a bash helper on
 * the other end of it. On a GitHub runner $SHELL is /bin/bash and the fallback
 * never fired; in a container job it is unset, /bin/sh is dash, and every
 * command in the body failed "not found" for an exit status of 127 (GitLab
 * pipeline 169, job 727). The pty is script's, not the shell's, so naming the
 * shell costs nothing and settles what runs the body -- which is why runPty
 * below has always spelled bash out.
 */
function runTtyEmit({ initArgs = "", env, label }) {
  return failOnProcessDeadline(spawnSync(
    "script",
    [
      "-qec",
      `bash -c 'source "$1"; installer_ui_init ${initArgs}; `
        + `installer_ui_emit bootstrap installer starting initial begin 3' _ '${helper}'`,
      "/dev/null",
    ],
    { encoding: "utf8", env, ...processGuard() },
  ), { label });
}

/*
 * Like runPty, but the terminal never reaches EOF (#441).
 *
 * runPty hands spawnSync an `input` string, which closes stdin as soon as it
 * is written. Under `script` that closes the pty master, so a read on the
 * slave returns EOF immediately - and installer_ui_select treats a failed read
 * as a read error, breaks out with status 1, and restores the caller's traps
 * on the way. Everything after that runs with SIGTERM back at its default
 * disposition, which is what killed the harness with 143 and looked for all
 * the world like the widget ignoring its own trap.
 *
 * So the menu was never waiting for input, and the test was not testing
 * interruption. Here stdin is left open for the life of the child: the widget
 * genuinely blocks, and the signal arrives while its trap is installed.
 *
 * The body prints its own pid so the signal can reach the shell running the
 * widget rather than `script`, which would not be the process under test.
 */
function runPtyInterrupted(body, marker, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "script",
      ["-qefE", "never", "-c", `bash -c '${body}' _ '${helper}'`, "/dev/null"],
      { env: { ...process.env, TERM: "xterm", ...env } },
    );
    let stdout = "";
    let signalled = false;
    let innerPid = null;
    child.stdout.setEncoding("utf8");
    const watchdog = ptyWatchdog({ label: "runPtyInterrupted", kill: () => child.kill("SIGKILL") });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      watchdog.touch();
      const pid = stdout.match(/PID=(\d+)/u);
      if (pid) innerPid = Number(pid[1]);
      // Only once the marker is on screen is the trap known to be installed.
      if (!signalled && innerPid && stdout.includes(marker)) {
        signalled = true;
        try { process.kill(innerPid, "SIGTERM"); } catch { /* already gone */ }
      }
    });
    child.on("error", reject);
    child.on("close", (status) => {
      watchdog.stop();
      if (watchdog.reason) {
        reject(watchdog.error({ stdout }));
        return;
      }
      resolve({ status, stdout, signalled });
    });
  });
}

/*
 * Like runPtyInterrupted, but instead of one signal it storms SIGTERM across
 * live menu redraws: every millisecond it sends a signal and a down-arrow, so
 * the widget keeps re-rendering while signals land (#625). The storm only
 * starts once the marker is on screen, so the trap is known to be armed and
 * every signal is trapped rather than fatal.
 */
function runPtyStorm(body, marker, signals) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "script",
      ["-qefE", "never", "-c", `bash -c '${body}' _ '${helper}'`, "/dev/null"],
      { env: { ...process.env, TERM: "xterm" } },
    );
    let stdout = "";
    let stormed = false;
    let remaining = signals;
    let innerPid = null;
    child.stdout.setEncoding("utf8");
    const watchdog = ptyWatchdog({ label: "runPtyStorm", kill: () => child.kill("SIGKILL") });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      watchdog.touch();
      const pid = stdout.match(/PID=(\d+)/u);
      if (pid) innerPid = Number(pid[1]);
      if (!stormed && innerPid && stdout.includes(marker)) {
        stormed = true;
        void (async () => {
          while (remaining > 0) {
            remaining -= 1;
            try { process.kill(innerPid, "SIGTERM"); } catch { return; }
            child.stdin.write("\x1b[B");
            await nextTurn();
          }
        })();
      }
    });
    child.on("error", reject);
    child.stdin.on("error", () => {});
    child.on("close", (status) => {
      watchdog.stop();
      if (watchdog.reason) {
        reject(watchdog.error({ stdout }));
        return;
      }
      resolve({ status, stdout, stormed });
    });
  });
}

/*
 * Like runPty, but stdin is written once and then left open (#611).
 *
 * runPty hands spawnSync an `input` string, which closes stdin as soon as it
 * has been written; under `script` that tears down the pty master. Wherever
 * the *end* of the input carries meaning, that is a race rather than a
 * setup detail: installer_ui_read_key reads the first byte of an Escape and
 * then does a short second read to tell a lone Escape from an arrow
 * sequence, so whether the teardown beats that second read decides which
 * branch the widget takes. On a loaded CI runner it went the other way, the
 * widget waited for a key that was never coming, and the run hung until the
 * deadline killed it (#611, seen on a pull request that could not touch
 * these tests).
 *
 * Holding stdin open makes silence read as idleness, which is what a real
 * terminal does, so the widget leaves through its own logic instead. This is
 * the same shape scripts/installer-simulation.test.mjs was moved onto for
 * the identical fault (#512); this file's driver was never brought across.
 *
 * Only the tests whose input ends without a terminator need it. A test that
 * sends a trailing carriage return terminates on its own and keeps the
 * simpler spawnSync driver.
 */
function runPtyOpenStdin(body, input, env = {}, waitFor = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "script",
      ["-qefE", "never", "-c", `bash -c '${body}' _ '${helper}'`, "/dev/null"],
      { env: { ...process.env, TERM: "xterm", ...env } },
    );
    let stdout = "";
    child.stdout.setEncoding("utf8");
    const watchdog = ptyWatchdog({ label: "runPtyOpenStdin", kill: () => child.kill("SIGKILL") });
    // Written once, then left open: never child.stdin.end(). With waitFor, the
    // write waits until that text is on screen: a widget that prints its prompt
    // only after switching to raw mode (#1874) would otherwise see canonical
    // line-discipline editing of the input instead of the raw bytes.
    let written = false;
    const write = () => {
      if (written) return;
      written = true;
      child.stdin.write(input);
    };
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      watchdog.touch();
      if (waitFor !== null && stdout.includes(waitFor)) write();
    });
    child.on("error", reject);
    child.stdin.on("error", () => { /* child exited first; nothing to write to */ });
    if (waitFor === null) write();
    child.on("close", (status) => {
      watchdog.stop();
      if (watchdog.reason) {
        reject(watchdog.error({ stdout }));
        return;
      }
      resolve({ status, stdout });
    });
  });
}

function runPty(body, input, env = {}, transcript = "/dev/null") {
  const result = spawnSync(
    "script",
    ["-qefE", "never", "-c", `bash -c '${body}' _ '${helper}'`, transcript],
    {
      encoding: "utf8",
      input,
      timeout: PTY_DEADLINE_MS,
      killSignal: "SIGKILL",
      env: { ...process.env, TERM: "xterm", ...env },
    },
  );
  return failOnPtyDeadline(result, { label: "runPty", deadlineMs: PTY_DEADLINE_MS });
}

function runPtyTimed(body, input, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "script",
      ["-qefE", "never", "-c", `bash -c '${body}' _ '${helper}'`, "/dev/null"],
      { env: { ...process.env, TERM: "xterm", ...env } },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const watchdog = ptyWatchdog({ label: "runPtyTimed", kill: () => child.kill("SIGKILL") });
    // The input goes in, and stdin closes, once the prompt is on screen: the widget prints it
    // only after switching to raw mode (#1874), the same event runPtyOpenStdin waits for.
    let sent = false;
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      watchdog.touch();
      if (!sent && stdout.includes("Value: ")) {
        sent = true;
        child.stdin.write(input);
        child.stdin.end();
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; watchdog.touch(); });
    child.on("error", reject);
    child.stdin.on("error", () => { /* child exited first; nothing to write to */ });
    child.on("close", (status, signal) => {
      watchdog.stop();
      if (watchdog.reason) {
        reject(watchdog.error({ stdout, stderr }));
        return;
      }
      resolve({ status, signal, stdout, stderr });
    });
  });
}

describe("installer semantic UI", () => {
  it("renders a bounded plain event with the canonical fields", () => {
    const result = runHelper(["--plain"]);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      "phase=bootstrap component=installer state=starting reason=initial action=begin elapsed=3s\n",
    );
    expect(result.stdout).not.toMatch(/\x1b\[/u);
  });

  it("rejects arbitrary field content instead of echoing untrusted values", () => {
    const result = failOnProcessDeadline(spawnSync(
      "bash",
      [
        "-c",
        'source "$1"; installer_ui_init --plain; installer_ui_emit bootstrap installer starting "SECRET_VALUE=do-not-print" begin 3',
        "installer-ui-test",
        helper,
      ],
      { encoding: "utf8", ...processGuard() },
    ), { label: "rejects arbitrary field content" });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("reason=unknown");
    expect(result.stdout).not.toContain("SECRET_VALUE");
    expect(result.stdout).not.toContain("do-not-print");
  });

  it.each([
    ["non-TTY", {}],
    ["NO_COLOR", { NO_COLOR: "1" }],
    ["TERM=dumb", { TERM: "dumb" }],
  ])("does not emit ANSI in %s mode", (_label, env) => {
    const result = runHelper([], env);

    expect(result.status).toBe(0);
    expect(result.stdout).not.toMatch(/\x1b\[/u);
  });

  it("does not emit ANSI when output is redirected", () => {
    const target = mkdtempSync(join(tmpdir(), "orbit-installer-ui-"));
    const output = join(target, "output");
    try {
      const result = failOnProcessDeadline(spawnSync(
        "bash",
        [
          "-c",
          'source "$1"; installer_ui_init; installer_ui_emit bootstrap installer starting initial begin 3 > "$2"',
          "installer-ui-test",
          helper,
          output,
        ],
        { encoding: "utf8", env: { ...process.env, TERM: "xterm" }, ...processGuard() },
      ), { label: "does not emit ANSI when output is redirected" });

      expect(result.status).toBe(0);
      expect(readFileSync(output, "utf8")).not.toMatch(/\x1b\[/u);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("uses ANSI only for an actual TTY when color is allowed", () => {
    const colorEnv = { ...process.env, TERM: "xterm" };
    delete colorEnv.NO_COLOR;
    const result = runTtyEmit({ env: colorEnv, label: "uses ANSI only for an actual TTY" });

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/\x1b\[/u);
    expect(result.stdout).toContain("bootstrap");
    expect(result.stdout).toContain("installer");
    expect(result.stdout).not.toContain("phase=");
  });

  it.each([
    ["NO_COLOR", { NO_COLOR: "1", TERM: "xterm" }],
    ["TERM=dumb", { TERM: "dumb" }],
  ])("refuses forced TTY color when %s disables it", (_label, overrides) => {
    const env = { ...process.env, ...overrides };
    if (!("NO_COLOR" in overrides)) delete env.NO_COLOR;
    const result = runTtyEmit({ initArgs: "--tty", env, label: "refuses forced TTY color" });

    expect(result.status).toBe(0);
    expect(result.stdout).not.toMatch(/\x1b\[/u);
  });

  it("selects menu rows with arrows and Enter without colour-only state", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; choice="$(installer_ui_select 3 "Choose" install install Install update Update repair Repair exit Exit)"; printf "\\nCHOICE=%s\\n" "$choice"',
      "\x1b[B\r",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("> 1) Install");
    expect(result.stdout).toContain("CHOICE=update");
  });

  it("supports numbered menu fallback on a dumb terminal", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; choice="$(installer_ui_select 3 "Choose" install install Install update Update)"; printf "CHOICE=%s\\n" "$choice"',
      "2\r",
      { TERM: "dumb" },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).not.toMatch(/\x1b\[/u);
    expect(result.stdout).toContain("CHOICE=update");
  });

  it("echoes typed text on a dumb terminal that does not repaint (#1874 O-F1)", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Proceed (yes/N): " 64)"; printf "\\nVALUE=%s\\n" "$value"',
      "yesplease\r",
      { TERM: "dumb" },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("VALUE=yesplease");
    // Once for the echo as typed, once for VALUE=.
    expect(result.stdout.split("yesplease").length - 1).toBe(2);
  });

  it("erases the last typed character on a dumb terminal (#1874 O-F5)", async () => {
    const result = await runPtyOpenStdin(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Answer: " 64)"; printf "\\nVALUE=%s\\n" "$value"',
      "abcX\x7f\r",
      { TERM: "dumb" },
      "Answer: ",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/VALUE=abc\r?\n/u);
    expect(result.stdout).toContain("abcX\b \b");
  });

  it("does not echo a secret on a dumb terminal (#1874)", () => {
    const secret = "not-echoed-dumb-value";
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_secret 3 "Secret: " 64)"; printf "\\nLENGTH=%s\\n" "${#value}"',
      `${secret}\r`,
      { TERM: "dumb" },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout).toContain(`LENGTH=${secret.length}`);
  });

  it("treats Escape as cancellation in the numbered fallback", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; if choice="$(installer_ui_select 3 "Choose" install install Install update Update)"; then printf "CHOICE=%s\\n" "$choice"; else printf "STATUS=%s\\n" "$?"; fi',
      "\x1b\r",
      { TERM: "dumb" },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("STATUS=130");
    expect(result.stdout).not.toContain("CHOICE=");
  });

  it.each([
    ["TERM=dumb", { TERM: "dumb" }],
    ["plain mode", { ORBIT_INSTALLER_PLAIN: "1" }],
  ])("uses sequence-free canonical text input for %s", (_label, env) => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Value: " 64)"; printf "VALUE=%s\\n" "$value"',
      "safe-value\r",
      env,
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("VALUE=safe-value");
    expect(result.stdout).not.toMatch(/\x1b\[/u);
  });

  it("fits fixed menu labels to a narrow terminal using an ASCII fallback", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; choice="$(installer_ui_select 3 "Choose" install install "Install Orbit with a deliberately long descriptive label" update "Update Orbit with another deliberately long label")"; printf "CHOICE=%s\n" "$choice"',
      "1\r",
      { TERM: "dumb", COLUMNS: "32" },
    );

    expect(result.status).toBe(0);
    const menuLines = result.stdout.split(/\r?\n/u).filter((line) => /^. \d\) /u.test(line));
    expect(menuLines.length).toBeGreaterThanOrEqual(2);
    expect(menuLines.every((line) => line.length <= 32)).toBe(true);
    expect(result.stdout).toContain("...");
    expect(result.stdout).not.toMatch(/[^\x00-\x7F]/u);
  });

  it("uses terminal cursor editing without persisting navigation sequences", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Value: " 64)"; printf "\\nVALUE=%s\\n" "$value"',
      "abcd\x1b[D\x1b[D\x08X\r",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("VALUE=aXcd");
    expect(result.stdout).not.toContain("[D[D");
  });

  it("keeps cursor editing available when colour is disabled", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Value: " 64)"; printf "\\nVALUE=%s\\n" "$value"',
      "abcd\x1b[D\x1b[D\x08X\r",
      { NO_COLOR: "1", TERM: "xterm" },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("VALUE=aXcd");
    expect(result.stdout).not.toContain("[D[D");
  });

  it("supports Home, End and Delete without inserting escape bytes", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Value: " 64)"; printf "\\nVALUE=%s\\n" "$value"',
      "abcd\x1b[H\x1b[3~X\x1b[F\x1b[D\x1b[3~\r",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("VALUE=Xbc");
    expect(result.stdout).not.toContain("[3~");
  });

  it("ignores unsupported escape sequences during text entry", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Value: " 64)"; printf "\\nVALUE=%s\\n" "$value"',
      "abc\x1b[999~def\r",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("VALUE=abcdef");
    expect(result.stdout).not.toContain("999");
  });

  it("consumes unsupported CSI parameters without inserting their bytes", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Value: " 64)"; printf "\\nVALUE=%s\\n" "$value"',
      "abc\x1b[1;5Cdef\r",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("VALUE=abcdef");
    expect(result.stdout).not.toMatch(/1;5C/u);
  });

  it("does not emit ANSI while editing text on a dumb terminal", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Value: " 64)"; printf "\\nVALUE=%s\\n" "$value"',
      "ab\x1b[D X\r",
      { TERM: "dumb" },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("VALUE=a Xb");
    expect(result.stdout).not.toMatch(/\x1b\[/u);
  });

  it("ignores arrow keys in plain mode on a normal TERM (#1874, #1834)", async () => {
    const result = await runPtyOpenStdin(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Value: " 64)"; printf "\\nVALUE=%s\\n" "$value"',
      "ab\x1b[DX\r",
      { ORBIT_INSTALLER_PLAIN: "1" },
      "Value: ",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("VALUE=abX");
    expect(result.stdout).not.toContain("\b");
    expect(result.stdout).not.toMatch(/\x1b\[/u);
  });

  it("consumes unsupported parameterized and SS3 escape sequences completely", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Value: " 64)"; printf "\\nVALUE=%s\\n" "$value"',
      "abc\x1b[1;2A\x1bOA\x1b[?25lXYZ\r",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("VALUE=abcXYZ");
    expect(result.stdout).not.toContain("1;2");
    expect(result.stdout).not.toContain("25l");
  });

  it("rejects multiline bracketed paste as one unsafe value", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; if value="$(installer_ui_read_text 3 "Value: " 64)"; then printf "VALUE=%s\\n" "$value"; else printf "REJECTED=%s\\n" "$?"; fi',
      "\x1b[200~first\r\nsecond\x1b[201~\r",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("REJECTED=2");
    expect(result.stdout).not.toContain("VALUE=first");
  });

  it("rejects an incomplete bracketed paste at terminal EOF", async () => {
    const result = await runPtyTimed(
      'source "$1"; exec 3<>/dev/tty; if value="$(installer_ui_read_text 3 "Value: " 64)"; then printf "VALUE=%s\\n" "$value"; else printf "REJECTED=%s\\n" "$?"; fi',
      "\x1b[200~partial",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("REJECTED=1");
    expect(result.stdout).not.toContain("VALUE=partial");
  }, PTY_TEST_TIMEOUT_MS);

  it("keeps secret input out of terminal output and supports editing", () => {
    const secret = "private-widget-secret";
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_secret 3 "Secret: " 64)"; printf "LENGTH=%s\\n" "${#value}"',
      `${secret}\x1b[D\x7fX\r`,
    );

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout).toContain(`LENGTH=${secret.length}`);
  });

  it("restores terminal state when text entry is cancelled with Escape", async () => {
    const result = await runPtyOpenStdin(
      'source "$1"; exec 3<>/dev/tty; before="$(stty -g <&3)"; if value="$(installer_ui_read_text 3 "Value: " 64)"; then status=0; else status=$?; fi; after="$(stty -g <&3)"; printf "STATUS=%s RESTORED=%s\\n" "$status" "$([[ "$before" == "$after" ]] && printf yes || printf no)"',
      "\x1b",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("STATUS=130 RESTORED=yes");
  }, PTY_TEST_TIMEOUT_MS);

  it("restores terminal state when text entry reaches EOF", async () => {
    const result = await runPtyTimed(
      'source "$1"; exec 3<>/dev/tty; before="$(stty -g <&3)"; if value="$(installer_ui_read_text 3 "Value: " 64)"; then status=0; else status=$?; fi; after="$(stty -g <&3)"; printf "STATUS=%s RESTORED=%s\n" "$status" "$([[ "$before" == "$after" ]] && printf yes || printf no)"',
      "\x04",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("STATUS=1 RESTORED=yes");
  }, PTY_TEST_TIMEOUT_MS);

  it("restores terminal state when text entry is interrupted by a signal", async () => {
    const result = await runPtyInterrupted(
      `source "$1"; exec 3<>/dev/tty; before="$(stty -g <&3)"; printf "PID=%s\\n" "$BASHPID"; `
      + `if installer_ui_read_text 3 "Value: " 64 >/dev/null; then status=0; else status=$?; fi; `
      + `after="$(stty -g <&3)"; printf "STATUS=%s RESTORED=%s\\n" "$status" "$([[ "$before" == "$after" ]] && printf yes || printf no)"`,
      "Value: ",
    );

    expect(result.signalled).toBe(true);
    expect(result.stdout).toContain("STATUS=130 RESTORED=yes");
  }, PTY_TEST_TIMEOUT_MS);

  it("cancels the raw single-key menu with a lone Escape and restores the terminal", async () => {
    const result = await runPtyOpenStdin(
      'source "$1"; exec 3<>/dev/tty; before="$(stty -g <&3)"; if choice="$(installer_ui_select 3 "Choose" install install Install update Update)"; then status=0; else status=$?; fi; after="$(stty -g <&3)"; printf "STATUS=%s RESTORED=%s CHOICE=%s\n" "$status" "$([[ "$before" == "$after" ]] && printf yes || printf no)" "${choice:-none}"',
      "\x1b",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("STATUS=130 RESTORED=yes CHOICE=none");
  }, PTY_TEST_TIMEOUT_MS);

  it("restores terminal state when the raw single-key menu is interrupted by a signal", async () => {
    const result = await runPtyInterrupted(
      `source "$1"; exec 3<>/dev/tty; before="$(stty -g <&3)"; printf "PID=%s\\n" "$BASHPID"; `
      + `if installer_ui_select 3 "Choose" install install Install update Update >/dev/null; then status=0; else status=$?; fi; `
      + `after="$(stty -g <&3)"; printf "STATUS=%s RESTORED=%s\\n" "$status" "$([[ "$before" == "$after" ]] && printf yes || printf no)"`,
      "1) Install",
    );

    expect(result.signalled).toBe(true);
    expect(result.stdout).toContain("STATUS=130 RESTORED=yes");
  }, PTY_TEST_TIMEOUT_MS);

  it("survives a signal storm across live menu redraws without a parse error (#625)", async () => {
    // A wide menu makes the vulnerable window wide: before the fix, every
    // render and redraw forked one command substitution per label while the
    // INT/TERM/HUP trap was armed, and a signal landing inside one corrupted
    // bash's trap re-parse ("trap: line 2: unexpected EOF while looking for
    // matching `)'"), aborted the sourced context past the stty restore, and
    // left the terminal raw. The storm reproduced that in most runs on bash
    // 5.2.21 and 5.2.37; with fitting hoisted out of the armed window it must
    // never happen.
    const items = [...Array(40).keys()]
      .map((i) => `id${i + 1} "Menu entry number ${i + 1} long enough to need fitting"`)
      .join(" ");
    const result = await runPtyStorm(
      `source "$1"; exec 3<>/dev/tty; before="$(stty -g <&3)"; printf "PID=%s\\n" "$BASHPID"; `
      + `if installer_ui_select 3 "Choose" id1 ${items} >/dev/null; then status=0; else status=$?; fi; `
      + `after="$(stty -g <&3)"; printf "STATUS=%s RESTORED=%s\\n" "$status" "$([[ "$before" == "$after" ]] && printf yes || printf no)"`,
      "40)",
      150,
    );

    expect(result.stormed).toBe(true);
    expect(result.stdout).not.toMatch(/unexpected EOF|syntax error/u);
    expect(result.stdout).toContain("STATUS=130 RESTORED=yes");
  }, PTY_TEST_TIMEOUT_MS);

  it("preserves a caller's own INT trap after a widget restores it", () => {
    const result = runPty(
      'source "$1"; exec 3<>/dev/tty; trap "printf CALLER_TRAP_RAN" INT; installer_ui_read_text 3 "Value: " 64 >/dev/null; kill -INT $BASHPID; printf DONE',
      "abc\r",
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("CALLER_TRAP_RAN");
    expect(result.stdout).toContain("DONE");
  });

  it("labels TTY output as simulation without affecting ordinary output", () => {
    const colorEnv = { ...process.env, TERM: "xterm" };
    delete colorEnv.NO_COLOR;
    const simulated = runTtyEmit({ initArgs: "--simulation", env: colorEnv, label: "simulated" });
    const ordinary = runTtyEmit({ env: colorEnv, label: "ordinary" });

    expect(simulated.status).toBe(0);
    expect(simulated.stdout).toContain("[SIMULATION]");
    expect(ordinary.status).toBe(0);
    expect(ordinary.stdout).not.toContain("SIMULATION");
  });

  it("labels plain output with simulation=true without affecting ordinary output", () => {
    const simulated = runHelper(["--plain", "--simulation"]);
    const ordinary = runHelper(["--plain"]);

    expect(simulated.status).toBe(0);
    expect(simulated.stdout).toContain("simulation=true");
    expect(simulated.stdout).not.toMatch(/\x1b\[/u);
    expect(ordinary.status).toBe(0);
    expect(ordinary.stdout).not.toContain("simulation");
  });
});

// Wide characters in text prompts (#1885). A tiny terminal model: one line of
// cells, a cursor column, double-width for East Asian wide characters, and
// only the controls the widget may use (\b, \r, CSI K/D/C). Overwriting half
// of a wide character blanks the other half, as real terminals do.
// Unicode East Asian Width W and F ranges (EastAsianWidth.txt), written out
// independently of the implementation.
const WIDE_RANGES = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec],
  [0x23f0, 0x23f0], [0x23f3, 0x23f3], [0x25fd, 0x25fe], [0x2614, 0x2615],
  [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1],
  [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce],
  [0x26d4, 0x26d4], [0x26ea, 0x26ea], [0x26f2, 0x26f3], [0x26f5, 0x26f5],
  [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b],
  [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755],
  [0x2757, 0x2757], [0x2795, 0x2797], [0x27b0, 0x27b0], [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55], [0x2e80, 0x303e],
  [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0xa4cf], [0xa960, 0xa97f],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f],
  [0xff01, 0xff60], [0xffe0, 0xffe6], [0x16fe0, 0x16fe4], [0x17000, 0x18cff],
  [0x1b000, 0x1b2ff], [0x1f004, 0x1f004], [0x1f0cf, 0x1f0cf], [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a], [0x1f200, 0x1f320], [0x1f32d, 0x1f335], [0x1f337, 0x1f37c],
  [0x1f37e, 0x1f393], [0x1f3a0, 0x1f3ca], [0x1f3cf, 0x1f3d3], [0x1f3e0, 0x1f3f0],
  [0x1f3f4, 0x1f3f4], [0x1f3f8, 0x1f43e], [0x1f440, 0x1f440], [0x1f442, 0x1f4fc],
  [0x1f4ff, 0x1f53d], [0x1f54b, 0x1f54e], [0x1f550, 0x1f567], [0x1f57a, 0x1f57a],
  [0x1f595, 0x1f596], [0x1f5a4, 0x1f5a4], [0x1f5fb, 0x1f64f], [0x1f680, 0x1f6c5],
  [0x1f6cc, 0x1f6cc], [0x1f6d0, 0x1f6d2], [0x1f6d5, 0x1f6d7], [0x1f6dc, 0x1f6df],
  [0x1f6eb, 0x1f6ec], [0x1f6f4, 0x1f6fc], [0x1f7e0, 0x1f7eb], [0x1f7f0, 0x1f7f0],
  [0x1f90c, 0x1f93a], [0x1f93c, 0x1f945], [0x1f947, 0x1f9ff], [0x1fa70, 0x1faff],
  [0x20000, 0x3fffd],
];

function isWideChar(ch) {
  const cp = ch.codePointAt(0);
  return WIDE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
}

function displayWidth(text) {
  let width = 0;
  for (const ch of text) width += isWideChar(ch) ? 2 : 1;
  return width;
}

function renderFirstLine(stdout) {
  const cells = [];
  let col = 0;
  const blank = (at) => { cells[at] = " "; };
  const put = (ch) => {
    const w = isWideChar(ch) ? 2 : 1;
    for (let at = col; at < col + w; at++) {
      if (cells[at] === "") blank(at - 1);
      if (cells[at + 1] === "" && at + 1 >= col + w) blank(at + 1);
    }
    cells[col] = ch;
    if (w === 2) cells[col + 1] = "";
    col += w;
  };
  const chars = [...stdout];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === "\n" || (ch === "\r" && chars[i + 1] === "\n")) break;
    if (ch === "\r") { col = 0; continue; }
    if (ch === "\b") { col = Math.max(0, col - 1); continue; }
    if (ch === "\x1b" && chars[i + 1] === "[") {
      let j = i + 2;
      let param = "";
      while (/[0-9;?]/u.test(chars[j] ?? "")) param += chars[j++];
      const final = chars[j];
      const n = param === "" ? 1 : Number(param);
      if (final === "D") col = Math.max(0, col - n);
      else if (final === "C") col += n;
      else if (final === "K") {
        if (param === "2") cells.length = 0;
        else cells.length = Math.min(cells.length, col);
      }
      i = j;
      continue;
    }
    put(ch);
  }
  for (let at = 0; at < cells.length; at++) if (cells[at] === undefined) cells[at] = " ";
  return { text: cells.join("").replace(/\s+$/u, ""), column: col };
}

describe("installer text prompts with double-width characters (#1885)", () => {
  const body = 'source "$1"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Answer: " 64)"; printf "\\nVALUE=%s\\n" "$value"';
  const LEFT = "\x1b[D";
  const HOME = "\x1b[H";
  const RIGHT = "\x1b[C";
  const END = "\x1b[F";
  const DELETE = "\x1b[3~";
  const BACKSPACE = "\x7f";
  const modes = [
    ["dumb terminal", { TERM: "dumb" }],
    ["repainting terminal", { TERM: "xterm" }],
  ];
  // [name, keys typed before Enter, stored value, cursor offset in the value]
  const cases = [
    ["left arrows over a wide character", `a中b${LEFT}${LEFT}X`, "aX中b", 2],
    ["backspace after a wide character", `a中b${LEFT}${BACKSPACE}`, "ab", 1],
    ["backspace before a wide character", `a中b${LEFT}${LEFT}${BACKSPACE}`, "中b", 0],
    ["delete of a wide character", `a中b${HOME}${RIGHT}${DELETE}`, "ab", 1],
    ["inserting a wide character mid-line", `ab${LEFT}中`, "a中b", 2],
    ["home then typing before wide characters", `中文x${HOME}Y`, "Y中文x", 1],
    ["right arrow across a wide character", `a中b${HOME}${RIGHT}${RIGHT}X`, "a中Xb", 3],
    ["End after moving left over wide characters", `中文x${LEFT}${LEFT}${LEFT}${END}Y`, "中文xY", 4],
    ["left arrows over an emoji", `a🚀b${LEFT}${LEFT}X`, "aX🚀b", 2],
    ["backspace after a 🚀 emoji", `a🚀b${LEFT}${BACKSPACE}`, "ab", 1],
    ["delete of a 🪐 emoji", `x🪐y${HOME}${RIGHT}${DELETE}`, "xy", 1],
    ["home then typing before a ⌚ character", `⌚a${HOME}Y`, "Y⌚a", 1],
    ["right arrow across ⌚ and 🪐", `⌚🪐z${HOME}${RIGHT}${RIGHT}X`, "⌚🪐Xz", 3],
    ["End after left arrows over emoji", `🚀⌚z${LEFT}${LEFT}${END}Y`, "🚀⌚zY", 4],
  ];

  for (const [modeName, env] of modes) {
    for (const [name, keys, stored, cursorChars] of cases) {
      it(`shows exactly the stored value after ${name} on a ${modeName}`, async () => {
        const result = await runPtyOpenStdin(
          body,
          `${keys}\r`,
          { ...env, LC_ALL: "C.UTF-8" },
          "Answer: ",
        );

        expect(result.status).toBe(0);
        expect(result.stdout).toMatch(new RegExp(`VALUE=${stored}\\r?\\n`, "u"));
        const screen = renderFirstLine(result.stdout);
        expect(screen.text).toBe(`Answer: ${stored}`);
        // The cursor sits two columns past each wide character before it.
        expect(screen.column).toBe(
          displayWidth("Answer: ") + displayWidth([...stored].slice(0, cursorChars).join("")),
        );
      });
    }
  }
});

/*
 * A byte taken at a timeout (#1967).
 *
 * bash's `read -t` can store a byte in the variable and still return a status
 * above 128 when its timer fires as the byte lands. The readers treated every
 * such status as "nothing arrived" and threw the byte away; in the prune
 * prompt a dropped key can turn "yeas" or " yes" into the exact "yes".
 *
 * Deterministic, no timing: SHIM defines a `read` function that shadows the
 * builtin. Only the keystroke reads count (those with both -s and -t). On
 * call number SHIM_CALL it behaves like a read that lost the race:
 *  - SHIM_BYTE set: stores SHIM_BYTE (possibly empty) in the variable named
 *    by the last argument, consumes nothing, and returns 142;
 *  - SHIM_BYTE unset: performs the real read, then returns 142 even though it
 *    stored the byte.
 * Every other call is the builtin.
 */
const SHIM = `
__shim_calls=0
read() {
  local __shim_arg __shim_s=0 __shim_t=0 __shim_var="\${!#}" __shim_status=0
  for __shim_arg in "$@"; do
    [[ "$__shim_arg" == -t ]] && __shim_t=1
    [[ "$__shim_arg" == -*s* ]] && __shim_s=1
  done
  if ((__shim_s == 0 || __shim_t == 0)); then builtin read "$@"; return; fi
  __shim_calls=$((__shim_calls + 1))
  if ((__shim_calls != SHIM_CALL)); then builtin read "$@"; return; fi
  if [[ -n "\${SHIM_BYTE+x}" ]]; then
    printf -v "$__shim_var" '%s' "$SHIM_BYTE"
    return 142
  fi
  builtin read "$@" || __shim_status=$?
  ((__shim_status == 0)) || return "$__shim_status"
  return 142
}
`;
const shimFile = join(mkdtempSync(join(tmpdir(), "orbit-read-shim-")), "shim.bash");
writeFileSync(shimFile, SHIM);

/** Runs `body` with the shim loaded and fd 3 carrying `input` (printf %b escapes). */
function runShimmed(body, { input = "", call, byte }) {
  const env = { ...process.env, TERM: "xterm", SHIM_CALL: String(call) };
  delete env.SHIM_BYTE;
  if (byte !== undefined) env.SHIM_BYTE = byte;
  const result = failOnProcessDeadline(spawnSync(
    "bash",
    ["-c", `source "$1"; source "$2"; exec 3< <(printf '%b' "$3"); ${body}`, "shimmed", helper, shimFile, input],
    { encoding: "utf8", env, ...processGuard() },
  ), { label: "runShimmed" });
  return result;
}

describe("installer_ui_read_key and installer_ui_read_paste keep a byte taken at a timeout (#1967)", () => {
  const readKey = 'installer_ui_read_key 3 key; printf "KEY=%s\\n" "$key"';

  for (const [label, byte, expected] of [
    ["a printable key", "y", "char:y"],
    ["a newline", "\n", "enter"],
    ["a carriage return", "\r", "enter"],
  ]) {
    it(`${label} stored by a read that returned 142 is that key, not a timeout`, () => {
      const result = runShimmed(readKey, { call: 1, byte });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(`KEY=${expected}\n`);
    });
  }

  it("a 142 with an empty variable is still a timeout", () => {
    const result = runShimmed(readKey, { call: 1, byte: "" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("KEY=timeout\n");
  });

  it("ESC then a '[' that comes back with status 142, then A, is still up", () => {
    const result = runShimmed(readKey, { input: "\\033A", call: 2, byte: "[" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("KEY=up\n");
  });

  it("ESC [ then an 'A' that comes back with status 142 is still up", () => {
    const result = runShimmed(readKey, { input: "\\033[", call: 3, byte: "A" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("KEY=up\n");
  });

  it("a pasted payload keeps a byte that came back with status 142", () => {
    const result = runShimmed(
      'installer_ui_read_paste 3 64 out; status=$?; printf "STATUS=%s OUT=%s\\n" "$status" "$out"',
      { input: "a" + "c\\033[201~", call: 2, byte: "b" },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("STATUS=0 OUT=abc\n");
  });
});

describe("installer_ui_read_text keeps a whole answer when one byte comes back with status 142 (#1967)", () => {
  it('returns exactly " yes" for " yes" and Enter', async () => {
    const result = await runPtyOpenStdin(
      'source "$1"; source "$SHIM_FILE"; exec 3<>/dev/tty; value="$(installer_ui_read_text 3 "Answer: " 64)"; printf "\\nVALUE=[%s]\\n" "$value"',
      " yes\r",
      { SHIM_FILE: shimFile, SHIM_CALL: "2" },
      "Answer: ",
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/VALUE=\[ yes\]\r?\n/u);
  });
});
