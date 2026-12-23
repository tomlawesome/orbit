import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// #1295: the ClamAV image starts freshclam and clamd side by side. On a volume
// that already holds an older database, freshclam downloads the newer one while
// clamd is still starting, cannot tell clamd ("Clamd was NOT notified"), and
// clamd keeps the older set. The standard fix is a first, blocking freshclam
// run before the image's own entrypoint starts clamd. These tests run the
// entrypoint script docker-compose.yml declares against stand-in freshclam and
// /init programs and check the order of events.

const compose = readFileSync(new URL("../docker-compose.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n");

function clamavBlock() {
  const start = compose.indexOf("\n  orbit-clamav:\n");
  if (start < 0) throw new Error("orbit-clamav is not declared");
  const rest = compose.slice(start + 1);
  const end = rest.search(/\n {2}[a-z][a-z0-9-]*:\n|\n[a-z]/u);
  return end < 0 ? rest : rest.slice(0, end);
}

/**
 * The inline shell script of `entrypoint: [(/sbin/tini, --,)? /bin/sh, -c, |<script>]`,
 * or null.
 */
function entrypointScript() {
  const match = /\n {4}entrypoint:\n(?: {6}- \/sbin\/tini\n {6}- --\n)? {6}- \/bin\/sh\n {6}- -c\n {6}- \|\n((?: {8}.*\n|\n)+)/u.exec(`${clamavBlock()}\n`);
  return match ? match[1].replaceAll(/^ {8}/gmu, "") : null;
}

// Stand-in programs. Real `sleep` is used only through its absolute path: the
// stand-in `sleep` on PATH records its argument and returns at once, so that a
// day's wait between updater restarts costs nothing.
const realSleep = ["/bin/sleep", "/usr/bin/sleep"].find((path) => existsSync(path));

function sandbox({ freshclam, database = true }) {
  const dir = mkdtempSync(join(tmpdir(), "orbit-clamav-entrypoint-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "events.log");
  const runs = join(dir, "runs.log");
  const initPid = join(dir, "init.pid");
  // The stand-in signature directory is the sandbox directory itself.
  if (database) {
    writeFileSync(join(dir, "main.cvd"), "stand-in database");
    writeFileSync(join(dir, "daily.cvd"), "stand-in database");
  }
  const conf = join(dir, "freshclam.conf");
  writeFileSync(conf, "DatabaseOwner clamav\nNotifyClamd /etc/clamav/clamd.conf\nDatabaseMirror database.clamav.net\n");
  const program = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  program("chown", "exit 0");
  // shell-sleep-ok -- the stand-in `sleep` records its argument and returns at once; nothing waits
  program("sleep", `echo "sleep $*" >> ${log}`);
  // Runs the command after the time limit, remembering that there was one.
  program("timeout", `bound=$1; shift; ORBIT_TEST_BOUND=$bound "$@"`);
  // The stand-in updater. Run as a service (--daemon) it records itself and,
  // in "exit" mode, stops for its first two starts; otherwise it stays up
  // until the test kills the process group. Run once, it takes a moment, like
  // a real download, then either finishes or fails.
  program(
    "freshclam",
    [
      `config=$(printf '%s\\n' "$@" | sed -n 's/^--config-file=//p')`,
      `[ -n "$config" ] || config=${conf}`,
      `daemon=0; for arg in "$@"; do case "$arg" in --daemon|-d) daemon=1;; esac; done`,
      `if [ "$daemon" = 1 ]; then`,
      `  echo "updater-start $*" >> ${log}`,
      `  if grep -q '^NotifyClamd' "$config"; then echo "updater-notify-enabled" >> ${log}; fi`,
      `  starts=$(grep -c '^updater-start' ${log})`,
      `  if [ "$ORBIT_TEST_UPDATER" = exit ] && [ "$starts" -lt 3 ]; then echo "updater-exit" >> ${log}; exit 1; fi`,
      `  exec ${realSleep} 30`,
      `fi`,
      `echo "freshclam-start $*" >> ${log}`,
      `echo "\${ORBIT_TEST_BOUND:-unbounded}" >> ${runs}`,
      `if grep -q '^NotifyClamd' "$config"; then echo "notify-enabled" >> ${log}; fi`,
      // shell-sleep-ok -- the stand-in download takes a real moment, so an entrypoint that started init beside it would log init-start first
      `${realSleep} 0.3`,
      freshclam === "fail" ? `echo "freshclam-failed" >> ${log}; exit 2` : `echo "freshclam-done" >> ${log}`,
    ].join("\n"),
  );
  // Stands in for the image's /init given `clamd --foreground`: it is clamd.
  // It can wait until the updater has started a number of times, then lingers
  // and exits with the chosen code.
  program(
    "init",
    [
      `echo "init-start $*" >> ${log}`,
      `echo "$$" > ${initPid}`,
      `i=0; while [ "$i" -lt 80 ] && [ "$(grep -c '^updater-start' ${log})" -lt "\${ORBIT_TEST_WAIT_STARTS:-0}" ]; do ${realSleep} 0.05; i=$((i+1)); done`,
      `${realSleep} "\${ORBIT_TEST_LINGER:-0}"`,
      `exit "\${ORBIT_TEST_CLAMD_EXIT:-0}"`,
    ].join("\n"),
  );
  return { dir, bin, log, runs, initPid, conf };
}

/** Processes of a process group that are still alive (not zombies). */
function liveInGroup(group) {
  const alive = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(pgrp) === group && state !== "Z") alive.push(entry);
    } catch {
      // The process ended while looking.
    }
  }
  return alive;
}

function lines(path) {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
}

// Lines of the log that belong to the background updater or to `sleep`.
const sideEvent = /^(updater-|sleep)/u;

function run(script, box, { env = {} } = {}) {
  const { bin, dir, log, conf } = box;
  const adapted = script
    .replaceAll("/etc/clamav/freshclam.conf", conf)
    .replaceAll("/tmp/", `${dir}/`)
    .replaceAll("/var/lib/clamav", dir)
    .replaceAll(/(?<=\s)\/init(?=\s|$)/gmu, join(bin, "init"));
  const out = openSync(join(dir, "output.log"), "w");
  // setsid makes the shell the leader of its own process group, so the
  // updater loop it leaves behind can be found and ended afterwards.
  const result = spawnSync("setsid", ["/bin/sh", "-c", adapted, "orbit-clamav-entrypoint"], {
    env: { PATH: `${bin}:${process.env.PATH}`, ...env },
    stdio: ["ignore", out, out],
    timeout: 6_000,
  });
  closeSync(out);
  try {
    process.kill(-result.pid, "SIGKILL");
  } catch {
    // Nothing was left in the group.
  }
  for (let attempt = 0; attempt < 60 && liveInGroup(result.pid).length > 0; attempt += 1) spawnSync(realSleep, ["0.05"]);
  const left = liveInGroup(result.pid);
  if (left.length > 0) throw new Error(`stand-in processes outlived the test: ${left.join(" ")}`);
  const all = lines(log);
  return {
    status: result.status,
    pid: result.pid,
    all,
    events: all.filter((line) => !sideEvent.test(line)).map((line) => line.split(" ")[0]),
    side: all.filter((line) => sideEvent.test(line)),
    runs: lines(box.runs),
    initPid: lines(box.initPid)[0],
    output: readFileSync(join(dir, "output.log"), "utf8"),
  };
}

describe("ClamAV first signature update before clamd starts (#1295)", () => {
  it("declares an entrypoint that updates once before handing over to the image", () => {
    expect(entrypointScript()).not.toBeNull();
  });

  it("finishes the first freshclam run before the image's entrypoint (and so clamd) starts", () => {
    const script = entrypointScript();
    expect(script).not.toBeNull();
    const result = run(script, sandbox({ freshclam: "ok" }));
    expect(result.events).toEqual(["freshclam-start", "freshclam-done", "init-start"]);
  });

  it("starts the image's entrypoint anyway when the first update fails (offline host)", () => {
    const result = run(entrypointScript(), sandbox({ freshclam: "fail" }));
    expect(result.events).toEqual(["freshclam-start", "freshclam-failed", "init-start"]);
    expect(result.status).toBe(0);
  });

  it("runs the first update without NotifyClamd, because clamd is not up to be told", () => {
    const result = run(entrypointScript(), sandbox({ freshclam: "ok" }));
    expect(result.events).not.toContain("notify-enabled");
  });

  it("downloads the first database itself when there is none, with no time limit and before clamd starts", () => {
    // Not a fresh install: Docker seeds a new named volume from the image's
    // bundled database (#1585). With no main database at all (a bind mount or
    // an emptied volume) there is nothing to scan with, so one blocking
    // download, with no time limit (a bounded run would cut a slow ~200 MB
    // download short and start it over), finishes before clamd starts. The
    // image no longer does this for us: clamd is started by our script.
    const result = run(entrypointScript(), sandbox({ freshclam: "ok", database: false }));
    expect(result.events).toEqual(["freshclam-start", "freshclam-done", "init-start"]);
    expect(result.runs).toEqual(["unbounded"]);
    expect(result.status).toBe(0);
  });

  it("does not notify clamd during the download with no database", () => {
    const result = run(entrypointScript(), sandbox({ freshclam: "ok", database: false }));
    expect(result.events).not.toContain("notify-enabled");
  });

  it("exits non-zero and never starts clamd when the download with no database fails", () => {
    const result = run(entrypointScript(), sandbox({ freshclam: "fail", database: false }));
    expect(result.events).toEqual(["freshclam-start", "freshclam-failed"]);
    expect(result.all).not.toContain("init-start");
    expect(result.all.filter((line) => line.startsWith("updater-start"))).toEqual([]);
    expect(result.status).not.toBe(0);
    expect(result.status).not.toBeNull();
  });

  it("updates first, within the time limit, when a main database file is present", () => {
    for (const file of ["main.cvd", "main.cld"]) {
      const box = sandbox({ freshclam: "ok", database: false });
      writeFileSync(join(box.dir, file), "stand-in database");
      const result = run(entrypointScript(), box);
      expect(result.events, file).toEqual(["freshclam-start", "freshclam-done", "init-start"]);
      expect(result.runs, file).toEqual(["120"]);
    }
  });

  it("still downloads the main database with no time limit, after the bounded update, when only a daily file is present", () => {
    for (const file of ["daily.cvd", "daily.cld"]) {
      const box = sandbox({ freshclam: "ok", database: false });
      writeFileSync(join(box.dir, file), "stand-in database");
      const result = run(entrypointScript(), box);
      expect(result.events, file).toEqual(["freshclam-start", "freshclam-done", "freshclam-start", "freshclam-done", "init-start"]);
      expect(result.runs, file).toEqual(["120", "unbounded"]);
      expect(result.events, file).not.toContain("notify-enabled");
    }
  });

  it("bounds the first update so an offline host cannot hold clamd back indefinitely", () => {
    expect(entrypointScript()).toMatch(/timeout \d+ freshclam /u);
  });
});

describe("clamd as the container's main process, freshclam beside it (#2123)", () => {
  it("starts the image's entrypoint last, as `clamd --foreground`, and becomes it", () => {
    const result = run(entrypointScript(), sandbox({ freshclam: "ok" }));
    expect(result.events.at(-1)).toBe("init-start");
    const start = result.all.find((line) => line.startsWith("init-start"));
    expect(start).toMatch(/^init-start( \S+)* clamd --foreground$/u);
    // exec: clamd is the very process the shell was, not a child of it.
    expect(Number(result.initPid)).toBe(result.pid);
  });

  it("exits with clamd's exit code, whatever it is", () => {
    for (const code of ["0", "3", "139"]) {
      const result = run(entrypointScript(), sandbox({ freshclam: "ok" }), { env: { ORBIT_TEST_CLAMD_EXIT: code } });
      expect(result.status, code).toBe(Number(code));
    }
  });

  it("starts the updater beside clamd once, as a service that checks once a day and still notifies clamd", () => {
    const result = run(entrypointScript(), sandbox({ freshclam: "ok" }), {
      env: { ORBIT_TEST_UPDATER: "stay", ORBIT_TEST_WAIT_STARTS: "1", ORBIT_TEST_LINGER: "0.5" },
    });
    const starts = result.all.filter((line) => line.startsWith("updater-start"));
    expect(starts).toHaveLength(1);
    expect(starts[0]).toContain("--daemon");
    expect(starts[0]).toContain("--checks=1");
    expect(result.all).toContain("updater-notify-enabled");
    // The first update is finished before the updater starts, and the
    // updater is not under the 120 second limit.
    expect(result.all.indexOf("freshclam-done")).toBeLessThan(result.all.findIndex((line) => line.startsWith("updater-start")));
    expect(result.runs).toEqual(["120"]);
    expect(result.events.at(-1)).toBe("init-start");
  });

  it("leaves clamd alone when the updater stops, logs a line, and starts it again only after a day's sleep", () => {
    const result = run(entrypointScript(), sandbox({ freshclam: "ok" }), {
      env: { ORBIT_TEST_UPDATER: "exit", ORBIT_TEST_WAIT_STARTS: "2", ORBIT_TEST_LINGER: "0.3", ORBIT_TEST_CLAMD_EXIT: "5" },
    });
    const sequence = result.side.filter((line) => line !== "updater-notify-enabled");
    expect(sequence.slice(0, 4).map((line) => line.replace(/^(updater-start|sleep) .*/u, "$1 ..."))).toEqual([
      "updater-start ...",
      "updater-exit",
      // shell-sleep-ok -- a recorded line compared as text; nothing waits
      "sleep ...",
      "updater-start ...",
    ]);
    // shell-sleep-ok -- the recorded argument compared as text; nothing waits
    expect(sequence[2]).toMatch(/^sleep (86400|1d)$/u);
    // clamd was started once, was not stopped for it, and still decides the exit code.
    expect(result.all.filter((line) => line.startsWith("init-start"))).toHaveLength(1);
    expect(result.status).toBe(5);
    expect(Number(result.initPid)).toBe(result.pid);
    expect(result.output).toMatch(/updater|freshclam/iu);
  });
});
