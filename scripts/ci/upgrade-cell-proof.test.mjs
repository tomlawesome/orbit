import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

/*
 * The two scripts a cell job runs around its cell (#2152 part 1): the verdict
 * first, the record last. The contract is in upgrade-cell-key.test.mjs,
 * sections 3 and 4.
 *
 * The Docker version is compared here, in the job, and not in classify. The
 * daemon a cell uses is started inside the job from the job image's own
 * `dockerd`, so `dockerd --version` on the runner is the version the cell
 * would run on, and it can be read before the daemon starts.
 *
 * `dockerd` is a stub on PATH. The package registry is a server on loopback,
 * so what is asserted is the request that arrived, not how it was sent.
 */
const VERDICT = fileURLToPath(new URL("./upgrade-cell-verdict.sh", import.meta.url));
const RECORD = fileURLToPath(new URL("./upgrade-cell-record.sh", import.meta.url));

const KEY = "ab".repeat(32);
const COMMIT = "fedcba987654".padEnd(40, "a");
const URL_OF_JOB = "https://gitlab.example.test/ai/orbit/-/jobs/900";
const DOCKER = "29.6.2";
const JOB_TOKEN = "TEST-JOB-TOKEN-NOT-REAL";
const MAIL = ["upgrade_cell", "latest-1", "mail"];
const SKIP = `upgrade_cell-latest-1-mail=skip ${KEY} 900 800 ${COMMIT} ${URL_OF_JOB} ${DOCKER}`;
const RUN = `upgrade_cell-latest-1-mail=run ${KEY}`;
const PASS = "upgrade-cell PASS version=v0.3.12 shape=mail seconds=171";

let work;
let bin;

function stub(name, body) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}
const dockerIs = (version) => stub("dockerd", `echo "Docker version ${version}, build 0123abc"`);
const gateFile = (text) => {
  mkdirSync(join(work, ".orbit-upgrade"), { recursive: true });
  writeFileSync(join(work, ".orbit-upgrade", "gate.env"), `${text}\n`);
};
const file = (name) => join(work, "upgrade-cells", name);
const cellLine = (text, name = "latest-1-mail.line") => {
  mkdirSync(join(work, "upgrade-cells"), { recursive: true });
  writeFileSync(file(name), `${text}\n`);
};

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "orbit-upgrade-proof-"));
  bin = join(work, "bin");
  mkdirSync(bin);
  dockerIs(DOCKER);
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const baseEnv = () => ({
  PATH: `${bin}:${process.env.PATH}`,
  HOME: work,
  CI: "true",
  CI_PROJECT_DIR: work,
  ORBIT_UPGRADE_SLOT_LATEST_1: "v0.3.12",
  ORBIT_UPGRADE_SLOT_LATEST_2: "v0.3.11",
  ORBIT_UPGRADE_SLOT_LATEST_3: "v0.3.10",
});

describe("upgrade-cell-verdict.sh", () => {
  const verdict = (args = MAIL, env = {}) => {
    const result = spawnSync("bash", [VERDICT, ...args], { cwd: work, encoding: "utf8", env: { ...baseEnv(), ...env }, timeout: 30_000 });
    return { ...result, lines: result.stdout.split("\n").filter(Boolean) };
  };
  const expectSkip = (result) => expect(result.status, result.stdout + result.stderr).toBe(0);
  const expectRun = (result) => {
    // 126 and 127 are bash's "cannot run the script": a missing script is not a verdict.
    expect([0, 126, 127, null], result.stderr).not.toContain(result.status);
    expect(result.stdout).not.toContain("upgrade-cell SKIP");
    expect(existsSync(file("latest-1-mail.line")), "a cell that runs has no verdict line yet").toBe(false);
  };

  it("skips with exactly the specification's line, then the job's URL, and keeps the line", () => {
    gateFile(SKIP);
    const result = verdict();
    expectSkip(result);
    const line = 'upgrade-cell SKIP version=v0.3.12 shape=mail reason="same inputs passed in job 900, pipeline 800, commit fedcba987654, key abababababab"';
    const at = result.lines.indexOf(line);
    expect(at, result.stdout).toBeGreaterThan(-1);
    expect(result.lines[at + 1]).toContain(URL_OF_JOB);
    expect(readFileSync(file("latest-1-mail.line"), "utf8").split("\n")[0]).toBe(line);
  });

  it.each([
    ["upgrade_cell_two_hop", "latest-3", "all-keys", "v0.3.10"],
    ["upgrade_cell_rollback", "latest-1", "rollback", "v0.3.12"],
    ["upgrade_cell_launcher", "latest-1", "launcher", "v0.3.12"],
  ])("skips %s %s %s under its own slot's release", (job, slot, shape, version) => {
    gateFile(SKIP.replace("upgrade_cell-latest-1-mail", `${job}-${slot}-${shape}`));
    const result = verdict([job, slot, shape]);
    expectSkip(result);
    expect(result.stdout).toContain(`upgrade-cell SKIP version=${version} shape=${shape} reason="same inputs passed in job 900,`);
    expect(existsSync(file(`${slot}-${shape}.line`))).toBe(true);
  });

  it("writes no proof of its own when it skips", () => {
    gateFile(SKIP);
    expectSkip(verdict());
    expect(existsSync(file("latest-1-mail.json"))).toBe(false);
  });

  it("runs when the runner's Docker version differs, and says so", () => {
    gateFile(SKIP);
    expectSkip(verdict());
    rmSync(join(work, "upgrade-cells"), { recursive: true });
    dockerIs("29.7.0");
    const result = verdict();
    expectRun(result);
    expect(result.stdout + result.stderr).toMatch(/docker/iu);
    expect(result.stdout + result.stderr).toContain("29.7.0");
  });

  it.each([
    ["a version that only starts the same", 'echo "Docker version 29.6.20, build 0123abc"'],
    ["no output", "exit 0"],
    ["a failure", "exit 1"],
    ["a failure after printing the right version", `echo "Docker version ${DOCKER}, build 0123abc"; exit 1`],
    ["no such command", "exit 127"],
    ["something else", "echo unknown"],
  ])("runs when dockerd gives %s", (_name, body) => {
    gateFile(SKIP);
    stub("dockerd", body);
    expectRun(verdict());
  });

  it.each([
    ["says run", RUN],
    ["is empty", ""],
    ["is the old gate's", "UPGRADE_CELLS=skip\nUPGRADE_CELLS_SINCE=feedface"],
    ["names only another cell", SKIP.replace("latest-1-mail", "latest-2-mail")],
    ["names a cell whose name only ends the same", `x${SKIP}`],
    ["has no Docker version", SKIP.replace(` ${DOCKER}`, "")],
    ["is cut short", `upgrade_cell-latest-1-mail=skip ${KEY}`],
    ["has a malformed key", SKIP.replace(KEY, "-")],
    ["has a malformed job", SKIP.replace(" 900 ", " x ")],
    ["has another word than skip", SKIP.replace("=skip", "=skipped")],
  ])("runs when the gate file %s", (_name, text) => {
    gateFile(text);
    expectRun(verdict());
  });

  it("runs when there is no gate file", () => expectRun(verdict()));

  it("runs when the slot's release is not known", () => {
    gateFile(SKIP);
    expectRun(verdict(MAIL, { ORBIT_UPGRADE_SLOT_LATEST_1: "" }));
  });
});

describe("upgrade-cell-record.sh", { timeout: 30_000 }, () => {
  let server;
  let requests;
  let answer;

  beforeEach(async () => {
    requests = [];
    answer = 201;
    server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        requests.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString("utf8") });
        response.writeHead(answer, { "content-type": "application/json" });
        response.end('{"message":"answered"}');
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  afterEach(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));

  // Not spawnSync: the server answers from this process.
  const record = (args = MAIL, env = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn("bash", [RECORD, ...args], {
        cwd: work,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...baseEnv(),
          CI_API_V4_URL: `http://127.0.0.1:${server.address().port}/api/v4`,
          CI_PROJECT_ID: "49",
          CI_JOB_ID: "901",
          CI_PIPELINE_ID: "801",
          CI_COMMIT_SHA: COMMIT,
          CI_JOB_TOKEN: JOB_TOKEN,
          ...env,
        },
      });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, output }));
    });

  const expectNothingRecorded = (result) => {
    expect(result.status, result.output).toBe(0);
    expect(requests).toEqual([]);
    expect(existsSync(file("latest-1-mail.json"))).toBe(false);
  };

  it("after a PASS uploads one record under the key, and keeps the same JSON in the job's own files", async () => {
    gateFile(RUN);
    cellLine(PASS);
    const result = await record();

    expect(result.status, result.output).toBe(0);
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.method).toBe("PUT");
    expect(request.url).toBe(`/api/v4/projects/49/packages/generic/upgrade-cell-pass/${KEY}/upgrade_cell-latest-1-mail.json`);
    expect(request.headers["job-token"]).toBe(JOB_TOKEN);
    const body = JSON.parse(request.body);
    expect(body).toEqual({ key: KEY, job: 901, pipeline: 801, commit: COMMIT, line: PASS, time: expect.any(String), docker: DOCKER });
    expect(body.time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/u);
    expect(JSON.parse(readFileSync(file("latest-1-mail.json"), "utf8"))).toEqual(body);
  });

  it("never shows the job token: not in the output, a command line or the kept file", async () => {
    // curl's command line is readable by every process in the job, the cell's leftovers included.
    stub("curl", `printf '%s\\n' "$*" >> "${work}/curl-args"\nexec /usr/bin/curl "$@"`);
    gateFile(RUN);
    cellLine(PASS);
    const result = await record();

    expect(requests).toHaveLength(1);
    expect(result.output).not.toContain(JOB_TOKEN);
    if (existsSync(join(work, "curl-args"))) expect(readFileSync(join(work, "curl-args"), "utf8")).not.toContain(JOB_TOKEN);
    expect(readFileSync(file("latest-1-mail.json"), "utf8")).not.toContain(JOB_TOKEN);
  });

  it.each([
    ["SKIP", 'upgrade-cell SKIP version=v0.3.12 shape=mail reason="x"'],
    ["FAIL", 'upgrade-cell FAIL version=v0.3.12 shape=mail step=seed assertion=x detail="upgrade-cell PASS"'],
    ["a PASS of another shape", "upgrade-cell PASS version=v0.3.12 shape=mailbox seconds=1"],
    ["empty", ""],
  ])("records nothing when the verdict line is %s", async (_name, line) => {
    gateFile(RUN);
    cellLine(line);
    expectNothingRecorded(await record());
  });

  it("records nothing when there is no verdict line, whatever another cell left", async () => {
    gateFile(RUN);
    cellLine(PASS, "latest-2-mail.line");
    expectNothingRecorded(await record());
  });

  it.each([
    ["has no key for the cell", "upgrade_cell-latest-1-mail=run -"],
    ["is empty", ""],
    ["names only another cell", RUN.replace("latest-1", "latest-2")],
    ["has a key that is not a key", "upgrade_cell-latest-1-mail=run ../../x"],
  ])("records nothing when the gate file %s", async (_name, text) => {
    gateFile(text);
    cellLine(PASS);
    expectNothingRecorded(await record());
  });

  it("records nothing when the gate file is missing", async () => {
    cellLine(PASS);
    expectNothingRecorded(await record());
  });

  it.each([["fails", "exit 1"], ["prints no version", "echo unknown"]])("records nothing when dockerd %s: a pass without its Docker version proves too little", async (_name, body) => {
    gateFile(RUN);
    cellLine(PASS);
    stub("dockerd", body);
    expectNothingRecorded(await record());
  });

  it("records a cell that ran although the gate said skip, as when the Docker version differed", async () => {
    gateFile(SKIP);
    cellLine(PASS);
    dockerIs("29.7.0");
    expect((await record()).status).toBe(0);
    expect(requests).toHaveLength(1);
    expect(JSON.parse(requests[0].body)).toMatchObject({ key: KEY, job: 901, docker: "29.7.0" });
  });

  it("does not fail a passed cell when the registry refuses the upload", async () => {
    answer = 403;
    gateFile(RUN);
    cellLine(PASS);
    const result = await record();
    expect(requests.length).toBeGreaterThan(0);
    expect(result.status, result.output).toBe(0);
  });
});
