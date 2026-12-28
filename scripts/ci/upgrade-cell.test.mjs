import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/*
 * scripts/ci/upgrade-cell.sh (#1664): one cell of the upgrade matrix, one old
 * version x one shape. Driven here with fake installers, a fake seed script,
 * fake shape scripts and a fake docker and git, from the issue text alone.
 *
 * Test hooks the issue names: UPGRADE_CELL_OLD_INSTALLER,
 * UPGRADE_CELL_NEW_INSTALLER, UPGRADE_CELL_SKIP_REGISTRY=1.
 *
 * Hooks the issue does NOT name and this file therefore chooses (the spec
 * should adopt them):
 *   UPGRADE_CELL_SEED        path of the upgrade-seed.sh to run
 *   UPGRADE_CELL_SHAPES_DIR  directory holding <shape>.sh
 *   UPGRADE_CELL_OLD_TREE    a ready old-operator tree; when set, step 2
 *                            (git fetch + git archive) is not run
 *   UPGRADE_CELL_TARGET      the install target directory (the working
 *                            directory of the installers and shape scripts)
 * Other env names used, taken from the design note and the CI file:
 *   SLOT (e.g. latest-1), SHAPE, ORBIT_UPGRADE_SINCE,
 *   ORBIT_UPGRADE_SLOT_LATEST_1.. (classify.env), IMAGE_NAME (candidate
 *   repository) and ORBIT_RELEASE_MANIFEST (candidate manifest, a JSON file
 *   with image.digest; the candidate digest is read from it).
 *
 * Decisions on spec gaps:
 *   - a step that fails with no assertion id of its own is reported as
 *     assertion=<step>-exited-0 (install, update, seed, shape);
 *   - shape provision/after_install failures are step=shape; the shape's
 *     assert and the seed script's readback failures are step=assert;
 *   - a shape/seed script reports its id as `assertion=<id>` somewhere in its
 *     output (the seed also prints `step=seed`);
 *   - a failed step 2 (git fetch/archive) is a FAIL with exit 1;
 *   - the "lane gate does not admit the job" skip is not covered: the spec
 *     does not say how the runner learns it.
 */
const cellScript = fileURLToPath(new URL("./upgrade-cell.sh", import.meta.url));

const CLAIM_CODE = "FAKE-CLAIM-CODE-7Q2X9";
const SECRET = "fake-session-secret-value-5d4c3b2a";
const DIGEST = `sha256:${"a".repeat(64)}`;
const WRONG_DIGEST = `sha256:${"b".repeat(64)}`;
const REPOSITORY = "orbit/candidate-fake";
const PREFLIGHT =
  "Orbit installer: configuration, OIDC discovery, and Docker Compose preflight passed; starting services.";

const scratch = [];
function tmp() {
  const dir = mkdtempSync(join(tmpdir(), "orbit-upgrade-cell-"));
  scratch.push(dir);
  return dir;
}
afterEach(() => {
  while (scratch.length > 0) rmSync(scratch.pop(), { recursive: true, force: true });
});

function exe(path, body) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
}

// What a real update now leaves (#1985): scripts/backup.sh in the folder, and
// the backup it took first, backups/orbit-*.tar (FAKE_BACKUPS_TAKEN of them,
// default one; the cell must find exactly one). `backup.sh --verify <file>`
// exits 0 unless FAKE_VERIFY_FAIL=1.
const updateLeavesBackup = (dir) => `
mkdir -p "${dir}/scripts" "${dir}/backups"
cat > "${dir}/scripts/backup.sh" <<'BACKUP'
#!/usr/bin/env bash
printf 'backup.sh %s\\n' "$*" >> "\${CALLS:-/dev/null}"
if [ "\${1:-}" = --verify ]; then
  [ -f "\${2:-}" ] || { echo "backup.sh: no such backup: \${2:-}" >&2; exit 1; }
  if [ "\${FAKE_VERIFY_FAIL:-0}" = 1 ]; then echo "backup.sh: the backup could not be verified: checksum mismatch" >&2; exit 1; fi
  echo "Orbit backup verified: $2"
  exit 0
fi
exit 0
BACKUP
taken="\${FAKE_BACKUPS_TAKEN:-1}"
n=0
while [ "$n" -lt "$taken" ]; do n=$((n + 1)); printf 'fake Orbit backup bundle %s\\n' "$n" > "${dir}/backups/orbit-20260101-00000$n.tar"; done`;

/* Each fake logs "<name> <args>" to $CALLS and obeys FAKE_FAIL_* variables. */
function buildWorld() {
  const root = tmp();
  const bin = join(root, "bin");
  const fakes = join(root, "fakes");
  const shapes = join(root, "shapes");
  const oldTree = join(root, "old-tree");
  const target = join(root, "target");
  const work = join(root, "work");
  for (const d of [bin, fakes, shapes, oldTree, target, work]) mkdirSync(d, { recursive: true });
  const calls = join(root, "calls.log");
  writeFileSync(calls, "");
  const manifest = join(root, "manifest.json");
  writeFileSync(
    manifest,
    JSON.stringify({ digest: DIGEST, image: { repository: `127.0.0.1:5000/${REPOSITORY}`, digest: DIGEST } }),
  );

  // Old installer: the failure line carries a claim code and a very long, multi-line message.
  exe(
    join(fakes, "old-install.sh"),
    `printf 'old-install %s | ORBIT_CHANNEL=%s\\n' "$*" "\${ORBIT_CHANNEL:-}" >> "$CALLS"
echo "claim code: ${CLAIM_CODE}"
if [ "\${FAKE_OLD_BACKUP:-0}" = 1 ]; then mkdir -p "\${UPGRADE_CELL_TARGET:?}/backups"; printf 'older\\n' > "\${UPGRADE_CELL_TARGET}/backups/orbit-20200101-000000.tar"; fi
if [ "\${FAKE_FAIL_INSTALL:-0}" = 1 ]; then
  echo "first line of a noisy failure with ${SECRET} inside"
  printf 'x%.0s' $(seq 1 600); echo
  echo "last line: claim code ${CLAIM_CODE}"
  exit 3
fi
exit 0`,
  );
  // New installer: records its environment, writes ORBIT_IMAGE like an update would.
  exe(
    join(fakes, "new-install.sh"),
    `printf 'new-install %s | ORBIT_REGISTRY=%s ORBIT_REPOSITORY=%s ORBIT_RELEASE_MANIFEST=%s ORBIT_CHANNEL=%s\\n' "$*" "\${ORBIT_REGISTRY:-}" "\${ORBIT_REPOSITORY:-}" "\${ORBIT_RELEASE_MANIFEST:-}" "\${ORBIT_CHANNEL:-}" >> "$CALLS"
if [ "\${FAKE_FAIL_UPDATE:-0}" = 1 ]; then echo "update refused: COMPOSE_FILE is not an Orbit setting"; exit 4; fi
digest="\${FAKE_IMAGE_DIGEST:-${DIGEST}}"
printf 'ORBIT_IMAGE=%s/%s@%s\\n' "\${ORBIT_REGISTRY:-x}" "\${ORBIT_REPOSITORY:-x}" "$digest" > "\${UPGRADE_CELL_TARGET:?}/.env-orbit"
${updateLeavesBackup("$UPGRADE_CELL_TARGET")}
[ "\${FAKE_NO_PREFLIGHT:-0}" = 1 ] || echo "${PREFLIGHT}"
exit 0`,
  );
  exe(
    join(fakes, "seed.sh"),
    `printf 'seed %s\\n' "$*" >> "$CALLS"
echo "claim code ${CLAIM_CODE}"
if [ "$1" = seed ] && [ -n "\${FAKE_FAIL_SEED:-}" ]; then
  echo "step=seed assertion=$FAKE_FAIL_SEED detail=\\"fake seed failure ${CLAIM_CODE}\\""; exit 1
fi
if [ "$1" = readback ] && [ -n "\${FAKE_FAIL_READBACK:-}" ]; then
  echo "assertion=$FAKE_FAIL_READBACK detail=\\"fake readback failure\\""; exit 1
fi
exit 0`,
  );
  for (const shape of ["plain", "mail", "secrets-file", "oidc", "all-keys"]) {
    exe(
      join(shapes, `${shape}.sh`),
      `printf 'shape-%s %s\\n' "${shape}" "$*" >> "$CALLS"
printf '%s stop=[%s]\\n' "$1" "\${UPGRADE_CELL_STOP_VERSION-unset}" >> "$CALLS.shape-env"
echo "token ${SECRET}"
if [ "$1" = "\${FAKE_FAIL_SHAPE_VERB:-none}" ]; then
  if [ "$1" = assert ]; then echo "assertion=\${FAKE_ASSERTION:-env-file-intact} detail=\\"fake drift\\""; fi
  exit 1
fi
exit 0`,
    );
  }
  // fake docker: logs; compose down can be made to fail; reports the running digest.
  exe(
    join(bin, "docker"),
    `printf 'docker %s\\n' "$*" >> "$CALLS"
if [ "\${1:-}" = compose ]; then
  case " $* " in
    *" down "*) [ "\${FAKE_FAIL_CLEANUP:-0}" = 1 ] && { echo "down failed" >&2; exit 1; } ;;
  esac
  exit 0
fi
# The spec reads: docker inspect orbit --format '{{.Config.Image}}'
if [ "\${1:-}" = inspect ] && [ "\${2:-}" = orbit ]; then
  echo "127.0.0.1:5000/${REPOSITORY}@\${FAKE_RUNNING_DIGEST:-${DIGEST}}"
  exit 0
fi
exit 1`,
  );
  // fake git: fetch is logged; archive emits a tar holding scripts/ and .env-orbit.example
  const gitSrc = join(root, "git-src");
  mkdirSync(join(gitSrc, "scripts"), { recursive: true });
  writeFileSync(join(gitSrc, "scripts/install.sh"), "#!/usr/bin/env bash\nexit 0\n");
  writeFileSync(join(gitSrc, ".env-orbit.example"), "ORBIT_PORT=3000\n");
  exe(
    join(bin, "git"),
    `printf 'git %s\\n' "$*" >> "$CALLS"
case "$1" in
  fetch) [ "\${FAKE_FAIL_GIT:-0}" = 1 ] && { echo "fatal: couldn't find remote ref" >&2; exit 128; }; exit 0 ;;
  archive) [ "\${FAKE_FAIL_GIT:-0}" = 1 ] && exit 128
    out=""; for a in "$@"; do case "$a" in --output=*) out="\${a#--output=}";; esac; done
    if [ -n "$out" ]; then tar -C "${gitSrc}" -cf "$out" scripts .env-orbit.example; else tar -C "${gitSrc}" -cf - scripts .env-orbit.example; fi ;;
  *) exit 0 ;;
esac`,
  );

  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    CALLS: calls,
    SLOT: "latest-1",
    SHAPE: "plain",
    ORBIT_UPGRADE_SINCE: "v0.3.5",
    ORBIT_UPGRADE_SLOT_LATEST_1: "v0.3.5",
    ORBIT_UPGRADE_SLOT_LATEST_2: "v0.3.4",
    ORBIT_UPGRADE_SLOT_LATEST_3: "",
    IMAGE_NAME: REPOSITORY,
    ORBIT_RELEASE_MANIFEST: manifest,
    UPGRADE_CELL_OLD_INSTALLER: join(fakes, "old-install.sh"),
    UPGRADE_CELL_NEW_INSTALLER: join(fakes, "new-install.sh"),
    UPGRADE_CELL_SKIP_REGISTRY: "1",
    UPGRADE_CELL_SEED: join(fakes, "seed.sh"),
    UPGRADE_CELL_SHAPES_DIR: shapes,
    UPGRADE_CELL_OLD_TREE: oldTree,
    UPGRADE_CELL_TARGET: target,
    // Present in the environment only; no fake prints it.
    ORBIT_FAKE_ENV_ONLY_SECRET: "fake-env-only-secret-0f1e2d3c",
  };
  return { root, work, calls, env };
}

function runCell(world, overrides = {}) {
  const env = { ...world.env, ...overrides };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const r = spawnSync("bash", [cellScript], { cwd: world.work, encoding: "utf8", env, timeout: 60_000 });
  const lines = r.stdout.split("\n").filter((l) => l.length > 0);
  return { ...r, lines, last: lines.at(-1) ?? "", all: r.stdout + r.stderr };
}

const callLog = (w) => readFileSync(w.calls, "utf8").split("\n").filter(Boolean);
const verdictLines = (r) => r.lines.filter((l) => l.startsWith("upgrade-cell "));
const artefact = (w, ext, slot = "latest-1", shape = "plain") => join(w.work, "upgrade-cells", `${slot}-${shape}.${ext}`);

function xmlAttrDecode(s) {
  return s.replaceAll("&quot;", '"').replaceAll("&#34;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}
function junit(w, slot, shape) {
  return readFileSync(artefact(w, "xml", slot, shape), "utf8");
}
function failureMessage(xml) {
  const m = /<failure[^>]*\smessage="([^"]*)"/.exec(xml);
  return m ? xmlAttrDecode(m[1]) : null;
}

function expectFail(r, w, { step, assertion, version = "v0.3.5", shape = "plain", slot = "latest-1" }) {
  expect(r.status, r.all).toBe(1);
  expect(r.last).toMatch(
    new RegExp(`^upgrade-cell FAIL version=${version} shape=${shape} step=${step} assertion=${assertion} detail="[^"\\n]*"$`),
  );
  expect(verdictLines(r)).toHaveLength(1);
  const detail = /detail="([^"]*)"$/.exec(r.last)[1];
  expect(detail.length).toBeLessThanOrEqual(200);
  expect(readFileSync(artefact(w, "line", slot, shape), "utf8").trimEnd()).toBe(r.last);
  const xml = junit(w, slot, shape);
  expect(xml).toContain(`name="${version}/${shape}"`);
  expect(failureMessage(xml)).toBe(r.last);
  expectNoSecrets(r, w);
}

function expectNoSecrets(r, w) {
  for (const s of [CLAIM_CODE, SECRET, w.env.ORBIT_FAKE_ENV_ONLY_SECRET]) {
    expect(r.all).not.toContain(s);
    for (const ext of ["line", "xml"]) {
      const p = artefact(w, ext, w.env.SLOT, w.env.SHAPE);
      if (existsSync(p)) expect(readFileSync(p, "utf8")).not.toContain(s);
    }
  }
}

describe("upgrade-cell.sh: PASS", () => {
  it("runs the steps in order and prints the PASS line last", () => {
    const w = buildWorld();
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    expect(r.last).toMatch(/^upgrade-cell PASS version=v0\.3\.5 shape=plain seconds=\d+$/);
    expect(verdictLines(r)).toHaveLength(1);
    const names = callLog(w).map((l) => l.split(" ").slice(0, 2).join(" "));
    const order = ["shape-plain provision", "old-install --plain", "seed seed", "shape-plain after_install", "new-install --plain", "shape-plain assert", "seed readback"];
    let from = 0;
    for (const step of order) {
      const at = names.findIndex((n, i) => i >= from && n === step);
      expect(at, `${step} in ${names.join(" | ")}`).toBeGreaterThanOrEqual(from);
      from = at + 1;
    }
    expectNoSecrets(r, w);
  });

  it("writes the .line artefact and a JUnit file with one case named <version>/<shape> and no failure", () => {
    const w = buildWorld();
    const r = runCell(w);
    expect(readFileSync(artefact(w, "line"), "utf8").trimEnd()).toBe(r.last);
    const xml = junit(w, "latest-1", "plain");
    expect(xml).toContain('name="v0.3.5/plain"');
    expect(xml.match(/<testcase\b/g)).toHaveLength(1);
    expect(xml).not.toContain("<failure");
  });

  it("passes the documented arguments and environment to the installers and the scripts", () => {
    const w = buildWorld();
    runCell(w, { SLOT: "latest-2", SHAPE: "mail" });
    const log = callLog(w);
    expect(log.find((l) => l.startsWith("old-install"))).toBe("old-install --plain --install | ORBIT_CHANNEL=v0.3.4");
    const update = log.find((l) => l.startsWith("new-install"));
    expect(update).toContain("--plain --update");
    expect(update).toContain("ORBIT_CHANNEL=preview");
    expect(callLog(w)).toContain("docker inspect orbit --format {{.Config.Image}}");
    expect(update).toContain("ORBIT_REGISTRY=127.0.0.1:5000");
    expect(update).toContain(`ORBIT_REPOSITORY=${REPOSITORY}`);
    expect(update).toContain(`ORBIT_RELEASE_MANIFEST=${w.env.ORBIT_RELEASE_MANIFEST}`);
    for (const l of log.filter((x) => x.startsWith("shape-mail"))) {
      expect(l).toContain(w.env.UPGRADE_CELL_TARGET);
      expect(l).toContain(w.env.UPGRADE_CELL_OLD_TREE);
    }
    const seed = log.find((l) => l.startsWith("seed seed"));
    expect(seed.split(" ")).toHaveLength(4); // seed seed <target> <base-url>
    expect(seed).toContain(w.env.UPGRADE_CELL_TARGET);
    expect(artefact(w, "line", "latest-2", "mail")).toSatisfy(existsSync);
  });

  it("tears the stack down with compose down -v after a pass", () => {
    const w = buildWorld();
    runCell(w);
    expect(callLog(w).join("\n")).toMatch(/docker compose .*down.* -v|docker compose .*down.*--volumes/);
  });

  it("checks the update's backup: after the update, exactly one new backups/orbit-*.tar, verified by the folder's scripts/backup.sh --verify (#1985)", () => {
    const w = buildWorld();
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    const log = callLog(w);
    const verifies = log.filter((l) => l.startsWith("backup.sh "));
    expect(verifies).toEqual([`backup.sh --verify ${w.env.UPGRADE_CELL_TARGET}/backups/orbit-20260101-000001.tar`]);
    expect(log.findIndex((l) => l.startsWith("backup.sh "))).toBeGreaterThan(log.findIndex((l) => l.startsWith("new-install")));
  });

  it("does not count a backup that was in the folder before the update (#1985)", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_OLD_BACKUP: "1" });
    expect(r.status, r.all).toBe(0);
    expect(callLog(w).filter((l) => l.startsWith("backup.sh "))).toEqual([`backup.sh --verify ${w.env.UPGRADE_CELL_TARGET}/backups/orbit-20260101-000001.tar`]);
  });

  it("fetches and archives the old release when no old tree is supplied", () => {
    const w = buildWorld();
    const r = runCell(w, { UPGRADE_CELL_OLD_TREE: undefined });
    expect(r.status, r.all).toBe(0);
    const log = callLog(w);
    expect(log).toContain("git fetch --depth=1 origin tag v0.3.5");
    expect(log.find((l) => l.startsWith("git archive"))).toMatch(/v0\.3\.5 scripts \.env-orbit\.example/);
  });
});

describe("upgrade-cell.sh: SKIP", () => {
  it.each(["ORBIT_UPGRADE_MATRIX", "ORBIT_UPGRADE_LAUNCHER"])("no longer skips for %s=false: the cell runs and passes (#2152)", (flag) => {
    const w = buildWorld();
    const r = runCell(w, { [flag]: "false" });
    expect(r.status, r.all).toBe(0);
    expect(r.last).toMatch(/^upgrade-cell PASS version=v0\.3\.5 shape=plain /);
    expect(callLog(w).some((l) => l.startsWith("new-install"))).toBe(true);
  });

  it("skips an empty slot with the slot's name, exit 0", () => {
    const w = buildWorld();
    const r = runCell(w, { SLOT: "latest-3", SHAPE: "oidc" });
    expect(r.status, r.all).toBe(0);
    expect(r.last).toBe('upgrade-cell SKIP version=- shape=oidc reason="slot latest-3 is empty"');
    expect(callLog(w).filter((l) => !l.startsWith("docker"))).toEqual([]);
    expect(readFileSync(artefact(w, "line", "latest-3", "oidc"), "utf8").trimEnd()).toBe(r.last);
    expect(junit(w, "latest-3", "oidc")).not.toContain("<failure");
  });

  it("also treats an unset slot variable as empty", () => {
    const w = buildWorld();
    const r = runCell(w, { SLOT: "latest-3", ORBIT_UPGRADE_SLOT_LATEST_3: undefined });
    expect(r.status).toBe(0);
    expect(r.last).toContain('reason="slot latest-3 is empty"');
  });
});

describe("upgrade-cell.sh: FAIL, every step", () => {
  it("old tree fetch failure is a FAIL", () => {
    const w = buildWorld();
    const r = runCell(w, { UPGRADE_CELL_OLD_TREE: undefined, FAKE_FAIL_GIT: "1" });
    expect(r.status, r.all).toBe(1);
    expect(r.last).toMatch(/^upgrade-cell FAIL version=v0\.3\.5 shape=plain step=\w+ assertion=\S+ detail="[^"]*"$/);
    expect(callLog(w).filter((l) => l.startsWith("old-install"))).toEqual([]);
  });

  it("provision failure: step=shape, nothing installed", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_FAIL_SHAPE_VERB: "provision" });
    expectFail(r, w, { step: "shape", assertion: "shape-exited-0" });
    expect(callLog(w).filter((l) => l.startsWith("old-install"))).toEqual([]);
  });

  it("old install failure: step=install install-exited-0, with a sanitised detail", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_FAIL_INSTALL: "1" });
    expectFail(r, w, { step: "install", assertion: "install-exited-0" });
    expect(callLog(w).filter((l) => l.startsWith("seed"))).toEqual([]);
  });

  it.each(["claim-code-found", "claim-accepted", "login-accepted", "item-created", "document-uploaded"])(
    "seed failure %s: step=seed with that id",
    (id) => {
      const w = buildWorld();
      const r = runCell(w, { FAKE_FAIL_SEED: id });
      expectFail(r, w, { step: "seed", assertion: id });
      expect(callLog(w).filter((l) => l.startsWith("shape-plain after_install"))).toEqual([]);
    },
  );

  it("after_install failure: step=shape, update never runs", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_FAIL_SHAPE_VERB: "after_install" });
    expectFail(r, w, { step: "shape", assertion: "shape-exited-0" });
    expect(callLog(w).filter((l) => l.startsWith("new-install"))).toEqual([]);
  });

  it("update exiting non-zero: step=update update-exited-0, with the installer's line as detail", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_FAIL_UPDATE: "1" });
    expectFail(r, w, { step: "update", assertion: "update-exited-0" });
    expect(r.last).toContain("COMPOSE_FILE");
    expect(callLog(w).filter((l) => l.startsWith("shape-plain assert"))).toEqual([]);
  });

  it("update exiting 0 without the preflight line: preflight-accepted", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_NO_PREFLIGHT: "1" });
    expectFail(r, w, { step: "update", assertion: "preflight-accepted" });
  });

  it("ORBIT_IMAGE naming another digest: image-is-candidate", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_IMAGE_DIGEST: WRONG_DIGEST });
    expectFail(r, w, { step: "assert", assertion: "image-is-candidate" });
    expect(callLog(w).filter((l) => l.startsWith("shape-plain assert"))).toEqual([]);
  });

  it("running container on another digest: image-is-candidate", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_RUNNING_DIGEST: WRONG_DIGEST });
    expectFail(r, w, { step: "assert", assertion: "image-is-candidate" });
  });

  it.each(["env-file-intact", "smtp-lines-retired", "overlay-retired", "mail-settings-imported", "secret-file-referenced", "oidc-intact"])(
    "shape assert failure %s is passed through; readback never runs",
    (id) => {
      const w = buildWorld();
      const r = runCell(w, { FAKE_FAIL_SHAPE_VERB: "assert", FAKE_ASSERTION: id });
      expectFail(r, w, { step: "assert", assertion: id });
      expect(callLog(w).filter((l) => l.startsWith("seed readback"))).toEqual([]);
    },
  );

  it.each(["health-ready", "item-readable", "document-readable"])("readback failure %s: step=assert", (id) => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_FAIL_READBACK: id });
    expectFail(r, w, { step: "assert", assertion: id });
  });

  it("the update left no new backup: update-backup-taken (#1985)", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_BACKUPS_TAKEN: "0" });
    expectFail(r, w, { step: "assert", assertion: "update-backup-taken" });
    expect(r.last).toContain("the update left 0 new backups/orbit-*.tar files, not exactly one");
    expect(callLog(w).filter((l) => l.startsWith("backup.sh "))).toEqual([]);
  });

  it("a backup that was already there does not stand in for the update's own: update-backup-taken (#1985)", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_BACKUPS_TAKEN: "0", FAKE_OLD_BACKUP: "1" });
    expectFail(r, w, { step: "assert", assertion: "update-backup-taken" });
    expect(r.last).toContain("the update left 0 new backups/orbit-*.tar files, not exactly one");
  });

  it("the update left two new backups: update-backup-taken (#1985)", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_BACKUPS_TAKEN: "2" });
    expectFail(r, w, { step: "assert", assertion: "update-backup-taken" });
    expect(r.last).toContain("the update left 2 new backups/orbit-*.tar files, not exactly one");
    expect(callLog(w).filter((l) => l.startsWith("backup.sh "))).toEqual([]);
  });

  it("the backup's --verify exiting non-zero: update-backup-verifies, with backup.sh's own line as detail (#1985)", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_VERIFY_FAIL: "1" });
    expectFail(r, w, { step: "assert", assertion: "update-backup-verifies" });
    expect(r.last).toContain("backup.sh: the backup could not be verified: checksum mismatch");
    expect(callLog(w).filter((l) => l.startsWith("backup.sh "))).toEqual([`backup.sh --verify ${w.env.UPGRADE_CELL_TARGET}/backups/orbit-20260101-000001.tar`]);
  });

  it("a failure still runs clean-up", () => {
    const w = buildWorld();
    runCell(w, { FAKE_FAIL_INSTALL: "1" });
    expect(callLog(w).join("\n")).toMatch(/docker compose .*down/);
  });

  it("detail is one line of at most 200 characters even for a 600-character multi-line failure", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_FAIL_INSTALL: "1" });
    expect(r.last).not.toContain("\n");
    expect(/detail="([^"]*)"$/.exec(r.last)[1].length).toBeLessThanOrEqual(200);
  });
});

describe("upgrade-cell.sh: clean-up failure", () => {
  it("prints the PASS verdict last and still exits 0 when compose down fails", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_FAIL_CLEANUP: "1" });
    expect(r.status, r.all).toBe(0);
    expect(r.last).toMatch(/^upgrade-cell PASS /);
    expect(r.stdout.trimEnd().split("\n").at(-1)).toBe(r.last);
    expect(verdictLines(r)).toHaveLength(1);
  });

  it("prints the FAIL verdict last and exits 1 when the step and clean-up both fail", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_FAIL_CLEANUP: "1", FAKE_FAIL_UPDATE: "1" });
    expect(r.status).toBe(1);
    expect(r.stdout.trimEnd().split("\n").at(-1)).toMatch(/^upgrade-cell FAIL .* step=update assertion=update-exited-0 /);
    expect(verdictLines(r)).toHaveLength(1);
    expect(failureMessage(junit(w, "latest-1", "plain"))).toBe(r.last);
  });
});

describe("upgrade-cell.sh: no secrets", () => {
  it.each([{}, { FAKE_FAIL_INSTALL: "1" }, { FAKE_FAIL_SEED: "claim-accepted" }, { FAKE_FAIL_UPDATE: "1" }])(
    "never prints the claim code, a token or an env-only secret (%j)",
    (overrides) => {
      const w = buildWorld();
      const r = runCell(w, overrides);
      expect(r.status === 0 || r.status === 1).toBe(true);
      expectNoSecrets(r, w);
    },
  );
});

describe("upgrade-cell.sh: candidate manifest window (#1665)", () => {
  it("hands the update a manifest that lists the cell's old version in updateFrom and releases, and v0.0.0", () => {
    const w = buildWorld();
    // Real registry step, fake docker: the manifest comes from the real
    // start-installer-registry.sh and write-test-manifest.sh.
    exe(
      join(w.root, "bin", "docker"),
      `printf 'docker %s\\n' "$*" >> "$CALLS"
case "$1" in
  load|tag|push|rmi) exit 0 ;;
  run) printf '%s\\n' "$(printf 'c%.0s' $(seq 1 64))"; exit 0 ;;
  compose) exit 0 ;;
  inspect) echo "127.0.0.1:5000/${REPOSITORY}@${DIGEST}"; exit 0 ;;
  image) case "$*" in
    *"{{.Id}}"*) echo "sha256:${"d".repeat(64)}" ;;
    *) echo "127.0.0.1:5000/${REPOSITORY}@${DIGEST}" ;;
  esac; exit 0 ;;
esac
exit 1`,
    );
    exe(join(w.root, "bin", "curl"), "exit 0");
    exe(join(w.root, "bin", "sleep"), "exit 0");
    const seen = join(w.root, "seen-manifest.json");
    exe(
      join(w.root, "fakes", "new-install.sh"),
      `cp "$ORBIT_RELEASE_MANIFEST" "${seen}"
${updateLeavesBackup("$UPGRADE_CELL_TARGET")}
echo "${PREFLIGHT}"
printf 'ORBIT_IMAGE=127.0.0.1:5000/${REPOSITORY}@${DIGEST}\\n' > "$UPGRADE_CELL_TARGET/.env-orbit"`,
    );
    const generated = fileURLToPath(new URL("../../.orbit-installer-registry-manifest.json", import.meta.url));
    try {
      const r = runCell(w, {
        UPGRADE_CELL_SKIP_REGISTRY: "0",
        ORBIT_RELEASE_MANIFEST: undefined,
        ORBIT_IMAGE_TAG: "orbit:test",
        ORBIT_IMAGE_ID: `sha256:${"d".repeat(64)}`,
        ORBIT_RUN_ID: "1",
        ORBIT_RUN_ATTEMPT: "1",
      });
      expect(existsSync(seen), r.all).toBe(true);
      const m = JSON.parse(readFileSync(seen, "utf8"));
      for (const list of [m.updateFrom, m.releases]) {
        expect(list).toContain("v0.3.5");
        expect(list).toContain("v0.0.0");
      }
    } finally {
      rmSync(generated, { force: true });
    }
  });
});

describe("upgrade-cell.sh: old release pulled through the GHCR cache, failed step's output shown (#1746)", () => {
  const CACHE = "cache.example.test:5001";

  // Old installer that records whether ORBIT_REGISTRY was set at all, and its value.
  function registryRecordingInstaller(w, body = "exit 0") {
    const path = join(w.root, "fakes", "old-install-registry.sh");
    exe(
      path,
      `if [ "\${ORBIT_REGISTRY+set}" = set ]; then echo "old-registry set=[\${ORBIT_REGISTRY}]" >> "$CALLS"; else echo "old-registry unset" >> "$CALLS"; fi
${body}`,
    );
    return path;
  }
  const oldRegistry = (w) => callLog(w).filter((l) => l.startsWith("old-registry"));
  const outputLines = (r) => r.all.split("\n").filter((l) => l.startsWith("upgrade-cell output: "));

  it("runs the old installer with ORBIT_REGISTRY set to the cache when CI_IMAGE_CACHE_GHCR is set", () => {
    const w = buildWorld();
    const r = runCell(w, { UPGRADE_CELL_OLD_INSTALLER: registryRecordingInstaller(w), CI_IMAGE_CACHE_GHCR: CACHE });
    expect(r.status, r.all).toBe(0);
    expect(oldRegistry(w)).toEqual([`old-registry set=[${CACHE}]`]);
  });

  it("gives the old installer no ORBIT_REGISTRY at all when CI_IMAGE_CACHE_GHCR is unset", () => {
    const w = buildWorld();
    const r = runCell(w, {
      UPGRADE_CELL_OLD_INSTALLER: registryRecordingInstaller(w),
      CI_IMAGE_CACHE_GHCR: undefined,
      ORBIT_REGISTRY: undefined,
    });
    expect(r.status, r.all).toBe(0);
    expect(oldRegistry(w)).toEqual(["old-registry unset"]);
  });

  it("gives the old installer no ORBIT_REGISTRY at all (not even empty) when CI_IMAGE_CACHE_GHCR is empty", () => {
    const w = buildWorld();
    const r = runCell(w, {
      UPGRADE_CELL_OLD_INSTALLER: registryRecordingInstaller(w),
      CI_IMAGE_CACHE_GHCR: "",
      ORBIT_REGISTRY: undefined,
    });
    expect(r.status, r.all).toBe(0);
    expect(oldRegistry(w)).toEqual(["old-registry unset"]);
  });

  it("still updates the candidate from 127.0.0.1:5000 when the cache is set", () => {
    const w = buildWorld();
    const r = runCell(w, { CI_IMAGE_CACHE_GHCR: CACHE });
    expect(r.status, r.all).toBe(0);
    const update = callLog(w).find((l) => l.startsWith("new-install"));
    expect(update).toContain("ORBIT_REGISTRY=127.0.0.1:5000");
    expect(update).not.toContain(CACHE);
  });

  it("on an install failure prints at most the last 5 non-blank lines, prefixed and redacted, verdict unchanged", () => {
    const w = buildWorld();
    const installer = join(w.root, "fakes", "old-install-noisy.sh");
    exe(
      installer,
      `echo "line-one early"
echo "line-two early"
echo "line-three kept"

echo "line-four kept with tok3n1234567890abcdefXYZ inside"
echo "   "
echo "line-five kept"
echo "line-six kept"
echo "line-seven kept"
exit 3`,
    );
    const r = runCell(w, { UPGRADE_CELL_OLD_INSTALLER: installer });
    expectFail(r, w, { step: "install", assertion: "install-exited-0" });
    const out = outputLines(r);
    expect(out).toHaveLength(5);
    expect(out.map((l) => l.slice("upgrade-cell output: ".length))).toEqual([
      "line-three kept",
      "line-four kept with [redacted] inside",
      "line-five kept",
      "line-six kept",
      "line-seven kept",
    ]);
    expect(r.all).not.toContain("tok3n1234567890abcdefXYZ");
    expect(r.all).not.toContain("line-two early");
    // The verdict line is still the last line, the only FAIL line, and the same in the artefacts.
    expect(r.all.split("\n").filter((l) => l.startsWith("upgrade-cell FAIL "))).toHaveLength(1);
    expect(r.last).toMatch(/^upgrade-cell FAIL /);
  });

  it("prints fewer than 5 lines when the step wrote fewer, and none of them blank", () => {
    const w = buildWorld();
    const installer = join(w.root, "fakes", "old-install-short.sh");
    exe(installer, `echo "only line"\necho\nexit 3`);
    const r = runCell(w, { UPGRADE_CELL_OLD_INSTALLER: installer });
    expect(r.status, r.all).toBe(1);
    expect(outputLines(r)).toEqual(["upgrade-cell output: only line"]);
  });
});

describe("upgrade-cell.sh: the old install must not use the candidate's release manifest (#1747)", () => {
  const CANDIDATE_MANIFEST = "/candidate/exported/manifest.json";

  // Old installer that records whether ORBIT_RELEASE_MANIFEST was set at all, and its value.
  function manifestRecordingInstaller(w) {
    const path = join(w.root, "fakes", "old-install-manifest.sh");
    exe(
      path,
      `if [ "\${ORBIT_RELEASE_MANIFEST+set}" = set ]; then echo "old-manifest set=[\${ORBIT_RELEASE_MANIFEST}]" >> "$CALLS"; else echo "old-manifest unset" >> "$CALLS"; fi
exit 0`,
    );
    return path;
  }
  const oldManifest = (w) => callLog(w).filter((l) => l.startsWith("old-manifest"));

  it("gives the old installer no ORBIT_RELEASE_MANIFEST at all (not even empty) when one is exported", () => {
    const w = buildWorld();
    const r = runCell(w, {
      UPGRADE_CELL_OLD_INSTALLER: manifestRecordingInstaller(w),
      ORBIT_RELEASE_MANIFEST: CANDIDATE_MANIFEST,
    });
    expect(oldManifest(w)).toEqual(["old-manifest unset"]);
    expect(r.all).not.toContain(CANDIDATE_MANIFEST);
  });

  it("still hands the update the candidate manifest path in the same run in which the old install saw none", () => {
    const w = buildWorld();
    const r = runCell(w, {
      UPGRADE_CELL_OLD_INSTALLER: manifestRecordingInstaller(w),
      ORBIT_RELEASE_MANIFEST: w.env.ORBIT_RELEASE_MANIFEST,
    });
    expect(r.status, r.all).toBe(0);
    expect(oldManifest(w)).toEqual(["old-manifest unset"]);
    const update = callLog(w).find((l) => l.startsWith("new-install"));
    expect(update).toContain(`ORBIT_RELEASE_MANIFEST=${w.env.ORBIT_RELEASE_MANIFEST}`);
  });
});

describe("upgrade-cell.sh: candidate manifest version (#1749)", () => {
  // Real start-installer-registry.sh and write-test-manifest.sh, fake docker:
  // cell_registry must pass ORBIT_IMAGE_VERSION on as TESTED_IMAGE_VERSION.
  function manifestSeenBy(imageVersion) {
    const w = buildWorld();
    exe(
      join(w.root, "bin", "docker"),
      `printf 'docker %s\\n' "$*" >> "$CALLS"
case "$1" in
  load|tag|push|rmi) exit 0 ;;
  run) printf '%s\\n' "$(printf 'c%.0s' $(seq 1 64))"; exit 0 ;;
  compose) exit 0 ;;
  inspect) echo "127.0.0.1:5000/${REPOSITORY}@${DIGEST}"; exit 0 ;;
  image) case "$*" in
    *"{{.Id}}"*) echo "sha256:${"d".repeat(64)}" ;;
    *) echo "127.0.0.1:5000/${REPOSITORY}@${DIGEST}" ;;
  esac; exit 0 ;;
esac
exit 1`,
    );
    exe(join(w.root, "bin", "curl"), "exit 0");
    exe(join(w.root, "bin", "sleep"), "exit 0");
    const seen = join(w.root, "seen-manifest.json");
    exe(
      join(w.root, "fakes", "new-install.sh"),
      `cp "$ORBIT_RELEASE_MANIFEST" "${seen}"
${updateLeavesBackup("$UPGRADE_CELL_TARGET")}
echo "${PREFLIGHT}"
printf 'ORBIT_IMAGE=127.0.0.1:5000/${REPOSITORY}@${DIGEST}\\n' > "$UPGRADE_CELL_TARGET/.env-orbit"`,
    );
    const generated = fileURLToPath(new URL("../../.orbit-installer-registry-manifest.json", import.meta.url));
    try {
      const r = runCell(w, {
        UPGRADE_CELL_SKIP_REGISTRY: "0",
        ORBIT_RELEASE_MANIFEST: undefined,
        ORBIT_IMAGE_TAG: "orbit:test",
        ORBIT_IMAGE_ID: `sha256:${"d".repeat(64)}`,
        ORBIT_RUN_ID: "1",
        ORBIT_RUN_ATTEMPT: "1",
        ORBIT_IMAGE_VERSION: imageVersion,
      });
      expect(existsSync(seen), r.all).toBe(true);
      return JSON.parse(readFileSync(seen, "utf8"));
    } finally {
      rmSync(generated, { force: true });
    }
  }

  it("writes the candidate image's version (ORBIT_IMAGE_VERSION) as the manifest version", () => {
    expect(manifestSeenBy("v0.3.7").version).toBe("v0.3.7");
  });

  it("keeps the default manifest version when ORBIT_IMAGE_VERSION is unset", () => {
    expect(manifestSeenBy(undefined).version).toBe("0.0.0-ci-test");
  });
});

/*
 * #1750: the oidc cell runs a stand-in OIDC provider (the tests/oidc sidecar)
 * and a docker shim for steps 4 and 7. Only what the spec fixes is asserted:
 * the fake docker's call log, the PATH each fake installer sees, and the args
 * the fake docker receives for an engine `docker run`. Function names, the
 * sidecar's container name and the shim's location are the builder's.
 *
 * Assumptions the builder must meet (the spec leaves them open, so the fake
 * docker answers every plausible sidecar command and the fake openssl/curl
 * answer the readiness probes):
 *   - the sidecar is started with a `docker run` whose args carry
 *     TEST_OIDC_ISSUER=https://orbit-oidc.invalid:4443/ and `--name <n>`;
 *   - it is stopped with `docker rm`/`stop`/`kill` naming <n>;
 *   - the shim reads the sidecar's address via `docker inspect` and adds
 *     `--add-host orbit-oidc.invalid:<that address>`;
 *   - the engine run is recognised as test-install-acceptance.sh does: a
 *     `docker run` whose args contain ` /opt/orbit/cli/orbit.js install `.
 */
const OIDC_HOST = "orbit-oidc.invalid";
const OIDC_ISSUER_URL = `https://${OIDC_HOST}:4443/`;
const SIDECAR_ADDRESS = "203.0.113.7";

function oidcWorld(shape) {
  const w = buildWorld();
  const bin = join(w.root, "bin");
  const fakes = join(w.root, "fakes");
  exe(
    join(bin, "docker"),
    `printf 'docker %s\\n' "$*" >> "$CALLS"
case "\${1:-}" in
  compose)
    case " $* " in *" down "*) [ "\${FAKE_FAIL_CLEANUP:-0}" = 1 ] && exit 1 ;; esac
    exit 0 ;;
  inspect)
    if [ "\${2:-}" = orbit ]; then echo "127.0.0.1:5000/${REPOSITORY}@\${FAKE_RUNNING_DIGEST:-${DIGEST}}"; exit 0; fi
    echo "${SIDECAR_ADDRESS}"; exit 0 ;;
  port) echo "127.0.0.1:40443"; exit 0 ;;
  *) exit 0 ;;
esac`,
  );
  // Readiness probes of any plausible kind succeed.
  exe(join(bin, "openssl"), `printf -- '-----BEGIN CERTIFICATE-----\\nZmFrZQ==\\n-----END CERTIFICATE-----\\n'`);
  exe(join(bin, "curl"), `printf '{"issuer":"${OIDC_ISSUER_URL}"}'`);
  // Wrap each fake installer: log which docker it resolves, optionally do an engine run.
  for (const [name, orig] of [
    ["old", w.env.UPGRADE_CELL_OLD_INSTALLER],
    ["new", w.env.UPGRADE_CELL_NEW_INSTALLER],
  ]) {
    const wrapper = join(fakes, `probe-${name}.sh`);
    exe(
      wrapper,
      `printf 'probe-${name} docker=%s\\n' "$(command -v docker)" >> "$CALLS"
docker ps >/dev/null 2>&1 || true
if [ "\${FAKE_ENGINE_RUN:-0}" = 1 ]; then
  docker run --rm --name engine-${name} fake/engine:1 /opt/orbit/cli/orbit.js install --plain >/dev/null 2>&1 || true
fi
exec bash "${orig}" "$@"`,
    );
    w.env[name === "old" ? "UPGRADE_CELL_OLD_INSTALLER" : "UPGRADE_CELL_NEW_INSTALLER"] = wrapper;
  }
  w.env.SHAPE = shape;
  w.fakeDocker = join(bin, "docker");
  return w;
}

const sidecarRunIndex = (log) => log.findIndex((l) => l.startsWith("docker ") && /\brun\b/.test(l) && l.includes("TEST_OIDC_ISSUER="));
const probeLines = (log, which) => log.filter((l) => l.startsWith(`probe-${which} `));
const probeDocker = (line) => /docker=(.*)$/.exec(line)[1];
const engineRuns = (log) => log.filter((l) => l.startsWith("docker run") && l.includes(" /opt/orbit/cli/orbit.js install "));

describe("upgrade-cell.sh: oidc stand-in provider (#1750)", () => {
  it("starts the tests/oidc sidecar with the stand-in issuer before step 4", () => {
    const w = oidcWorld("oidc");
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    const log = callLog(w);
    const start = sidecarRunIndex(log);
    expect(start, log.join("\n")).toBeGreaterThanOrEqual(0);
    expect(log[start]).toContain(`TEST_OIDC_ISSUER=${OIDC_ISSUER_URL}`);
    const oldInstall = log.findIndex((l) => l.startsWith("old-install"));
    expect(start).toBeLessThan(oldInstall);
  });

  it("stops the sidecar in clean-up after a pass", () => {
    const w = oidcWorld("oidc");
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    const log = callLog(w);
    const start = sidecarRunIndex(log);
    expect(start).toBeGreaterThanOrEqual(0);
    const name = /--name[ =](\S+)/.exec(log[start])?.[1];
    expect(name, log[start]).toBeTruthy();
    const readback = log.findIndex((l) => l.startsWith("seed readback"));
    const stop = log.findIndex((l, i) => i > readback && /^docker (rm|stop|kill)\b/.test(l) && l.includes(name));
    expect(stop, log.join("\n")).toBeGreaterThan(readback);
  });

  it.each([
    ["the old install (step 4)", { FAKE_FAIL_INSTALL: "1" }, "old-install"],
    ["the update (step 7)", { FAKE_FAIL_UPDATE: "1" }, "new-install"],
  ])("stops the sidecar in clean-up after a failure in %s", (_label, failEnv, lastStep) => {
    const w = oidcWorld("oidc");
    const r = runCell(w, failEnv);
    expect(r.status, r.all).toBe(1);
    const log = callLog(w);
    const start = sidecarRunIndex(log);
    expect(start, log.join("\n")).toBeGreaterThanOrEqual(0);
    const name = /--name[ =](\S+)/.exec(log[start])?.[1];
    expect(name, log[start]).toBeTruthy();
    const last = log.findLastIndex((l) => l.startsWith(lastStep));
    const stop = log.findIndex((l, i) => i > last && /^docker (rm|stop|kill)\b/.test(l) && l.includes(name));
    expect(stop, log.join("\n")).toBeGreaterThan(last);
  });

  it("puts a docker shim on PATH for steps 4 and 7", () => {
    const w = oidcWorld("oidc");
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    const log = callLog(w);
    const plain = w.fakeDocker;
    const old = probeLines(log, "old");
    const upd = probeLines(log, "new");
    expect(old).toHaveLength(1);
    expect(upd).toHaveLength(1);
    expect(probeDocker(old[0])).not.toBe(plain);
    expect(probeDocker(upd[0])).not.toBe(plain);
  });

  it.each(["plain", "mail", "secrets-file", "all-keys"])("%s: no sidecar, no shim, docker resolves to the plain docker", (shape) => {
    const w = oidcWorld(shape);
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    const log = callLog(w);
    expect(sidecarRunIndex(log)).toBe(-1);
    expect(log.join("\n")).not.toContain("TEST_OIDC_ISSUER");
    for (const which of ["old", "new"]) {
      const lines = probeLines(log, which);
      expect(lines).toHaveLength(1);
      expect(probeDocker(lines[0])).toBe(w.fakeDocker);
    }
  });

  it("an engine docker run through the shim gains the host entry, the read-only CA mount and NODE_EXTRA_CA_CERTS", () => {
    const w = oidcWorld("oidc");
    const r = runCell(w, { FAKE_ENGINE_RUN: "1" });
    expect(r.status, r.all).toBe(0);
    const log = callLog(w);
    const runs = engineRuns(log);
    expect(runs, log.join("\n")).toHaveLength(2); // step 4 and step 7
    for (const line of runs) {
      expect(line).toContain(`--add-host ${OIDC_HOST}:${SIDECAR_ADDRESS}`);
      const mount = /-v (\S+):(\S+):ro(?:\s|$)/.exec(line);
      expect(mount, line).not.toBeNull();
      const caEnv = /-e NODE_EXTRA_CA_CERTS=(\S+)/.exec(line);
      expect(caEnv, line).not.toBeNull();
      expect(caEnv[1]).toBe(mount[2]);
      // the original arguments survive
      expect(line).toContain("--rm --name engine-");
      expect(line).toContain("fake/engine:1 /opt/orbit/cli/orbit.js install --plain");
    }
  });

  it("other docker calls through the shim reach docker unchanged", () => {
    const w = oidcWorld("oidc");
    runCell(w);
    const log = callLog(w);
    expect(log.filter((l) => l === "docker ps").length).toBeGreaterThanOrEqual(2);
  });

  it("an engine docker run in a non-oidc cell gains nothing", () => {
    const w = oidcWorld("plain");
    const r = runCell(w, { FAKE_ENGINE_RUN: "1" });
    expect(r.status, r.all).toBe(0);
    for (const line of engineRuns(callLog(w))) {
      expect(line).not.toContain("--add-host");
      expect(line).not.toContain("NODE_EXTRA_CA_CERTS");
      expect(line).not.toMatch(/:ro\b/);
    }
  });
});

/*
 * A blocked starting release (#2113): v0.3.8 is in BLOCKED_STARTING_RELEASES
 * (scripts/ci/upgrade-versions.mjs, read for real here), so its latest-3 cell
 * has two hops: after the seed the candidate's direct update must be refused
 * before anything changes, naming the stop and its command, with the old
 * release still running; then the stop's own installer (slot latest-1, pinned
 * with ORBIT_CHANNEL=<tag> like the old install) updates to v0.3.10; then the
 * candidate updates as in every other cell.
 *
 * Fakes: the candidate installer refuses while .env-orbit does not record
 * v0.3.10 (FAKE_DIRECT_ACCEPTED=1 lets it through, FAKE_REFUSAL_NO_COMMAND=1
 * drops the command, FAKE_REFUSAL_TOUCHES_ENV=1 writes .env-orbit while
 * refusing; FAKE_REFUSAL_MAKES_BACKUPS / _MAKES_STAGING / _TAKES_BACKUP=1 leave
 * an orbit-install-backups/ stamp, a .orbit-install-staging.* folder or a
 * backups/orbit-*.tar while refusing); the stop installer records ORBIT_CHANNEL as the applied version
 * (FAKE_FAIL_STOP=1 fails, FAKE_STOP_VERSION overrides what it records).
 */
const BLOCKED = "v0.3.8";
const STOP = "v0.3.10";

function blockedWorld() {
  const w = buildWorld();
  const fakes = join(w.root, "fakes");
  const stopTree = join(w.root, "stop-tree");
  mkdirSync(stopTree, { recursive: true });
  exe(
    join(fakes, "candidate.sh"),
    `if [ "\${FAKE_DIRECT_ACCEPTED:-0}" != 1 ] && ! grep -qx "ORBIT_CONFIG_APPLIED_VERSION=${STOP}" "\${UPGRADE_CELL_TARGET:?}/.env-orbit" 2>/dev/null; then
  printf 'new-install %s | refused\\n' "$*" >> "$CALLS"
  [ "\${FAKE_REFUSAL_TOUCHES_ENV:-0}" != 1 ] || printf 'ORBIT_PORT=3001\\n' >> "$UPGRADE_CELL_TARGET/.env-orbit"
  [ "\${FAKE_REFUSAL_MAKES_BACKUPS:-0}" != 1 ] || mkdir -p "$UPGRADE_CELL_TARGET/orbit-install-backups/20260102-000000/originals"
  [ "\${FAKE_REFUSAL_MAKES_STAGING:-0}" != 1 ] || mkdir -p "$UPGRADE_CELL_TARGET/.orbit-install-staging.Xa1b2c"
  [ "\${FAKE_REFUSAL_TAKES_BACKUP:-0}" != 1 ] || { mkdir -p "$UPGRADE_CELL_TARGET/backups"; printf 'bundle\\n' > "$UPGRADE_CELL_TARGET/backups/orbit-20260102-000000.tar"; }
  echo "phase=identity component=image state=failed reason=update-path action=abort"
  if [ "\${FAKE_REFUSAL_NO_COMMAND:-0}" = 1 ]; then
    echo "Orbit installer: This install is on ${BLOCKED}. Update to ${STOP} first, then to v0.3.11."
  else
    echo "Orbit installer: This install is on ${BLOCKED}. It cannot update straight to v0.3.11: update to ${STOP} first with ORBIT_VERSION=${STOP} ./update.sh from this folder, then to v0.3.11."
  fi
  exit 1
fi
exec "${join(fakes, "new-install.sh")}" "$@"`,
  );
  exe(
    join(fakes, "stop-install.sh"),
    `printf 'stop-install %s | ORBIT_CHANNEL=%s ORBIT_RELEASE_MANIFEST=%s\\n' "$*" "\${ORBIT_CHANNEL:-}" "\${ORBIT_RELEASE_MANIFEST-unset}" >> "$CALLS"
echo "claim code: ${CLAIM_CODE}"
if [ "\${FAKE_FAIL_STOP:-0}" = 1 ]; then echo "stop update failed with ${SECRET} inside"; exit 5; fi
printf 'ORBIT_CONFIG_APPLIED_VERSION=%s\\n' "\${FAKE_STOP_VERSION:-$ORBIT_CHANNEL}" > "\${UPGRADE_CELL_TARGET:?}/.env-orbit"
exit 0`,
  );
  w.env = {
    ...w.env,
    SLOT: "latest-3",
    ORBIT_UPGRADE_SINCE: STOP,
    ORBIT_UPGRADE_SLOT_LATEST_1: STOP,
    ORBIT_UPGRADE_SLOT_LATEST_2: "v0.3.9",
    ORBIT_UPGRADE_SLOT_LATEST_3: BLOCKED,
    UPGRADE_CELL_NEW_INSTALLER: join(fakes, "candidate.sh"),
    UPGRADE_CELL_STOP_INSTALLER: join(fakes, "stop-install.sh"),
    UPGRADE_CELL_STOP_TREE: stopTree,
  };
  return w;
}

const blockedFail = (r, w, step, assertion) => expectFail(r, w, { step, assertion, version: BLOCKED, slot: "latest-3" });

describe("upgrade-cell.sh: a blocked starting release, two hops (#2113)", () => {
  it("checks the direct update is refused, then updates to the stop, then to the candidate, and passes", () => {
    const w = blockedWorld();
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    expect(r.last).toMatch(/^upgrade-cell PASS version=v0\.3\.8 shape=plain seconds=\d+$/);
    expect(verdictLines(r)).toHaveLength(1);
    const names = callLog(w).map((l) => l.split(" ").slice(0, 2).join(" "));
    const order = [
      "old-install --plain",
      "seed seed",
      "shape-plain after_install",
      "new-install --plain",
      "seed readback",
      "stop-install --plain",
      "new-install --plain",
      "shape-plain assert",
      "seed readback",
      "backup.sh --verify",
    ];
    let from = 0;
    for (const step of order) {
      const at = names.findIndex((n, i) => i >= from && n === step);
      expect(at, `${step} in ${names.join(" | ")}`).toBeGreaterThanOrEqual(from);
      from = at + 1;
    }
    const log = callLog(w);
    expect(log.filter((l) => l.startsWith("new-install"))).toHaveLength(2);
    expect(log.find((l) => l.startsWith("new-install"))).toBe("new-install --plain --update | refused");
    expect(log.filter((l) => l.startsWith("stop-install"))).toHaveLength(1);
    expect(readFileSync(artefact(w, "line", "latest-3"), "utf8").trimEnd()).toBe(r.last);
    expect(junit(w, "latest-3", "plain")).toContain('name="v0.3.8/plain"');
    expectNoSecrets(r, w);
  });

  it("hands the shape's assert step UPGRADE_CELL_STOP_VERSION equal to the stop (#2118)", () => {
    const w = blockedWorld();
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    const lines = readFileSync(`${w.calls}.shape-env`, "utf8").split("\n").filter(Boolean);
    expect(lines).toContain(`assert stop=[${STOP}]`);
  });

  it("runs the stop's installer as --update, pinned with ORBIT_CHANNEL=<stop> and without the candidate's manifest", () => {
    const w = blockedWorld();
    runCell(w);
    expect(callLog(w).find((l) => l.startsWith("stop-install"))).toBe(`stop-install --plain --update | ORBIT_CHANNEL=${STOP} ORBIT_RELEASE_MANIFEST=unset`);
  });

  it("gives the direct attempt the candidate's own update environment", () => {
    const w = blockedWorld();
    // The wrapper logs only "refused", so look through to the real fake: let it through once.
    const r = runCell(w, { FAKE_DIRECT_ACCEPTED: "1" });
    expect(r.status).toBe(1);
    const direct = callLog(w).find((l) => l.startsWith("new-install"));
    expect(direct).toContain("--plain --update");
    expect(direct).toContain("ORBIT_CHANNEL=preview");
    expect(direct).toContain("ORBIT_REGISTRY=127.0.0.1:5000");
    expect(direct).toContain(`ORBIT_RELEASE_MANIFEST=${w.env.ORBIT_RELEASE_MANIFEST}`);
  });

  it("fetches and archives the stop release when no stop tree is supplied", () => {
    const w = blockedWorld();
    const r = runCell(w, { UPGRADE_CELL_STOP_TREE: undefined, UPGRADE_CELL_STOP_INSTALLER: undefined });
    // The fake git archive holds an install.sh that exits 0 and records nothing, so the cell then fails its version check.
    blockedFail(r, w, "stop", "stop-version-applied");
    const log = callLog(w);
    expect(log).toContain(`git fetch --depth=1 origin tag ${STOP}`);
    expect(log.find((l) => l.startsWith(`git archive ${STOP}`))).toMatch(/v0\.3\.10 scripts \.env-orbit\.example/);
  });

  it("a stop tree that cannot be fetched: step=install stop-tree-fetched, nothing installed", () => {
    const w = blockedWorld();
    const r = runCell(w, { UPGRADE_CELL_STOP_TREE: undefined, FAKE_FAIL_GIT: "1" });
    blockedFail(r, w, "install", "stop-tree-fetched");
    expect(callLog(w).filter((l) => l.startsWith("old-install"))).toEqual([]);
  });

  it("a direct update that goes through: step=update direct-update-refused, the stop never runs", () => {
    const w = blockedWorld();
    const r = runCell(w, { FAKE_DIRECT_ACCEPTED: "1" });
    blockedFail(r, w, "update", "direct-update-refused");
    expect(callLog(w).filter((l) => l.startsWith("stop-install"))).toEqual([]);
  });

  it("a direct update refused for another reason: step=update direct-update-refused", () => {
    const w = blockedWorld();
    const r = runCell(w, { FAKE_DIRECT_ACCEPTED: "1", FAKE_FAIL_UPDATE: "1" });
    blockedFail(r, w, "update", "direct-update-refused");
    expect(callLog(w).filter((l) => l.startsWith("stop-install"))).toEqual([]);
  });

  it("a refusal that does not name the stop's command: refusal-names-stop", () => {
    const w = blockedWorld();
    const r = runCell(w, { FAKE_REFUSAL_NO_COMMAND: "1" });
    blockedFail(r, w, "update", "refusal-names-stop");
    expect(r.last).toContain("v0.3.10");
  });

  it("a refusal that changed .env-orbit: refusal-changed-nothing", () => {
    const w = blockedWorld();
    const r = runCell(w, { FAKE_REFUSAL_TOUCHES_ENV: "1" });
    blockedFail(r, w, "update", "refusal-changed-nothing");
    expect(callLog(w).filter((l) => l.startsWith("stop-install"))).toEqual([]);
  });

  it("the data not readable after the refusal: step=update with the seed's own id (refusal-left-app-running otherwise)", () => {
    const w = blockedWorld();
    const r = runCell(w, { FAKE_FAIL_READBACK: "item-intact" });
    blockedFail(r, w, "update", "item-intact");
    expect(callLog(w).filter((l) => l.startsWith("stop-install"))).toEqual([]);
  });

  it("the stop's update failing: step=stop stop-update-exited-0, the candidate never updates", () => {
    const w = blockedWorld();
    const r = runCell(w, { FAKE_FAIL_STOP: "1" });
    blockedFail(r, w, "stop", "stop-update-exited-0");
    expect(callLog(w).filter((l) => l.startsWith("new-install"))).toEqual(["new-install --plain --update | refused"]);
  });

  it("the stop leaving another version applied: step=stop stop-version-applied", () => {
    const w = blockedWorld();
    const r = runCell(w, { FAKE_STOP_VERSION: "v0.3.9" });
    blockedFail(r, w, "stop", "stop-version-applied");
  });

  it("a blocked release with no newer latest-1 to update through: step=install stop-release-named", () => {
    const w = blockedWorld();
    const r = runCell(w, { ORBIT_UPGRADE_SLOT_LATEST_1: BLOCKED });
    blockedFail(r, w, "install", "stop-release-named");
    expect(callLog(w).filter((l) => !l.startsWith("docker"))).toEqual([]);
  });

  it("leaves latest-1 and latest-2 one-hop: no refusal check, no stop", () => {
    for (const slot of ["latest-1", "latest-2"]) {
      const w = blockedWorld();
      const r = runCell(w, { SLOT: slot, UPGRADE_CELL_NEW_INSTALLER: join(w.root, "fakes", "new-install.sh") });
      expect(r.status, r.all).toBe(0);
      const log = callLog(w);
      expect(log.filter((l) => l.startsWith("new-install"))).toHaveLength(1);
      expect(log.filter((l) => l.startsWith("stop-install"))).toEqual([]);
      expect(log.filter((l) => l.startsWith("seed readback"))).toHaveLength(1);
    }
  });

  it("hands the candidate a manifest with the newest releases in releases and the stop, not the blocked one, in updateFrom", () => {
    const w = blockedWorld();
    exe(
      join(w.root, "bin", "docker"),
      `printf 'docker %s\\n' "$*" >> "$CALLS"
case "$1" in
  load|tag|push|rmi) exit 0 ;;
  run) printf '%s\\n' "$(printf 'c%.0s' $(seq 1 64))"; exit 0 ;;
  compose) exit 0 ;;
  inspect) echo "127.0.0.1:5000/${REPOSITORY}@${DIGEST}"; exit 0 ;;
  image) case "$*" in
    *"{{.Id}}"*) echo "sha256:${"d".repeat(64)}" ;;
    *) echo "127.0.0.1:5000/${REPOSITORY}@${DIGEST}" ;;
  esac; exit 0 ;;
esac
exit 1`,
    );
    exe(join(w.root, "bin", "curl"), "exit 0");
    exe(join(w.root, "bin", "sleep"), "exit 0");
    const seen = join(w.root, "seen-manifest.json");
    exe(join(w.root, "fakes", "candidate.sh"), `cp "$ORBIT_RELEASE_MANIFEST" "${seen}"; exit 1`);
    const generated = fileURLToPath(new URL("../../.orbit-installer-registry-manifest.json", import.meta.url));
    try {
      const r = runCell(w, {
        UPGRADE_CELL_SKIP_REGISTRY: "0",
        ORBIT_RELEASE_MANIFEST: undefined,
        ORBIT_IMAGE_TAG: "orbit:test",
        ORBIT_IMAGE_ID: `sha256:${"d".repeat(64)}`,
        ORBIT_RUN_ID: "1",
        ORBIT_RUN_ATTEMPT: "1",
      });
      expect(existsSync(seen), r.all).toBe(true);
      const m = JSON.parse(readFileSync(seen, "utf8"));
      expect(m.updateFrom).toContain(STOP);
      expect(m.updateFrom).toContain("v0.0.0");
      expect(m.updateFrom).not.toContain(BLOCKED);
      expect(m.releases.slice(0, 3)).toEqual([STOP, "v0.3.9", BLOCKED]);
    } finally {
      rmSync(generated, { force: true });
    }
  });
});

/*
 * #2113, the next part: the preview is checked after every hop (Done-when 2),
 * and the direct refusal leaves no installer folders behind. The seed's
 * readback is what checks the document and its preview; the cell runs it after
 * the stop's hop too, as step=stop, the seed's own id winning and
 * stop-readback-exited-0 otherwise (chosen here). A refusal that left an
 * orbit-install-backups/ entry, a .orbit-install-staging* folder or a new
 * backups/orbit-*.tar is refusal-changed-nothing, as a changed .env-orbit is.
 */
describe("upgrade-cell.sh: the preview after every hop, and a refusal that leaves nothing (#2113)", () => {
  // A seed whose readback fails only while the folder is on the stop (after hop one, before hop two).
  const seedFailingOnTheStop = (w, line) =>
    exe(
      join(w.root, "fakes", "seed.sh"),
      `printf 'seed %s\\n' "$*" >> "$CALLS"
if [ "$1" = readback ] && grep -qx "ORBIT_CONFIG_APPLIED_VERSION=${STOP}" "$2/.env-orbit" 2>/dev/null; then
  ${line}
  exit 1
fi
exit 0`,
    );

  it("reads the document and its preview back after the stop's hop, before the candidate's update", () => {
    const w = blockedWorld();
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    const names = callLog(w).map((l) => l.split(" ").slice(0, 2).join(" "));
    const stopAt = names.indexOf("stop-install --plain");
    const candidateAt = names.findIndex((n, i) => i > stopAt && n === "new-install --plain");
    expect(stopAt, names.join(" | ")).toBeGreaterThan(-1);
    expect(candidateAt, names.join(" | ")).toBeGreaterThan(stopAt);
    expect(names.slice(stopAt + 1, candidateAt), names.join(" | ")).toContain("seed readback");
    // One readback after the refusal, one after the stop, one after the candidate.
    expect(names.filter((n) => n === "seed readback")).toHaveLength(3);
  });

  it("a preview lost on the stop's hop: step=stop with the seed's id, preview-readable; the candidate never updates", () => {
    const w = blockedWorld();
    seedFailingOnTheStop(w, `echo "step=readback assertion=preview-readable detail=\\"the kept preview is gone\\""`);
    const r = runCell(w);
    blockedFail(r, w, "stop", "preview-readable");
    expect(callLog(w).filter((l) => l.startsWith("new-install"))).toEqual(["new-install --plain --update | refused"]);
  });

  it("a readback after the stop's hop that fails with no id of its own: step=stop stop-readback-exited-0", () => {
    const w = blockedWorld();
    seedFailingOnTheStop(w, "echo 'readback broke'");
    const r = runCell(w);
    blockedFail(r, w, "stop", "stop-readback-exited-0");
  });

  it("a refusal that made orbit-install-backups/: refusal-changed-nothing, the stop never runs", () => {
    const w = blockedWorld();
    const r = runCell(w, { FAKE_REFUSAL_MAKES_BACKUPS: "1" });
    blockedFail(r, w, "update", "refusal-changed-nothing");
    expect(callLog(w).filter((l) => l.startsWith("stop-install"))).toEqual([]);
  });

  it("a refusal that added a stamp to an orbit-install-backups/ the old install already had: refusal-changed-nothing", () => {
    const w = blockedWorld();
    const wrapped = join(w.root, "fakes", "old-install-with-folder.sh");
    exe(
      wrapped,
      `mkdir -p "\${UPGRADE_CELL_TARGET:?}/orbit-install-backups/20250101-000000"
exec "${join(w.root, "fakes", "old-install.sh")}" "$@"`,
    );
    const r = runCell(w, { UPGRADE_CELL_OLD_INSTALLER: wrapped, FAKE_REFUSAL_MAKES_BACKUPS: "1" });
    blockedFail(r, w, "update", "refusal-changed-nothing");
    expect(callLog(w).filter((l) => l.startsWith("stop-install"))).toEqual([]);
  });

  it("a refusal that left a .orbit-install-staging* folder: refusal-changed-nothing, the stop never runs", () => {
    const w = blockedWorld();
    const r = runCell(w, { FAKE_REFUSAL_MAKES_STAGING: "1" });
    blockedFail(r, w, "update", "refusal-changed-nothing");
    expect(callLog(w).filter((l) => l.startsWith("stop-install"))).toEqual([]);
  });

  it("a refusal that took an update backup (a new backups/orbit-*.tar): refusal-changed-nothing", () => {
    const w = blockedWorld();
    const r = runCell(w, { FAKE_OLD_BACKUP: "1", FAKE_REFUSAL_TAKES_BACKUP: "1" });
    blockedFail(r, w, "update", "refusal-changed-nothing");
    expect(callLog(w).filter((l) => l.startsWith("stop-install"))).toEqual([]);
  });
});

// #2118: step 7a proves the refusal restarted nothing by comparing the orbit container's start time.
describe("upgrade-cell.sh: step 7a checks the app's start time did not change (#2118)", () => {
  const STARTED = "docker inspect orbit --format {{.State.StartedAt}}";

  function startedWorld() {
    const w = blockedWorld();
    const dockerPath = join(w.root, "bin", "docker");
    const src = readFileSync(dockerPath, "utf8");
    // Answer the start-time ask: a stable value, or a new one from the second ask on.
    const patched = src.replace(
      "# The spec reads: docker inspect",
      `if [ "\${1:-}" = inspect ] && [ "\${2:-}" = orbit ] && [ "\${4:-}" = "{{.State.StartedAt}}" ]; then
  n=$(cat "$CALLS.started" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$CALLS.started"
  if [ "\${FAKE_STARTED_AT_CHANGES:-0}" = 1 ] && [ "$n" -ge 2 ]; then echo "2026-12-13T10:00:09Z"; else echo "2026-12-13T10:00:00Z"; fi
  exit 0
fi
# The spec reads: docker inspect`,
    );
    expect(patched).not.toBe(src);
    writeFileSync(dockerPath, patched);
    return w;
  }

  it("reads the start time before the refused update and again after it, then reads back once", () => {
    const w = startedWorld();
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    const log = callLog(w);
    const refused = log.findIndex((l) => l === "new-install --plain --update | refused");
    const asks = log.map((l, i) => (l === STARTED ? i : -1)).filter((i) => i >= 0);
    expect(asks.length, log.join("\n")).toBeGreaterThanOrEqual(2);
    expect(asks[0]).toBeLessThan(refused);
    const after = asks.find((i) => i > refused);
    expect(after, log.join("\n")).toBeDefined();
    const readback = log.findIndex((l, i) => i > refused && l.startsWith("seed readback"));
    expect(after).toBeLessThan(readback);
    // The readback is the next seed call after the refusal: no wait before it.
    const between = log.slice(refused + 1, readback).filter((l) => l.startsWith("seed"));
    expect(between).toEqual([]);
  });

  it("a different start time after the refused update fails step=update assertion=refusal-changed-nothing, and the stop never runs", () => {
    const w = startedWorld();
    const r = runCell(w, { FAKE_STARTED_AT_CHANGES: "1" });
    blockedFail(r, w, "update", "refusal-changed-nothing");
    expect(callLog(w).filter((l) => l.startsWith("stop-install"))).toEqual([]);
  });

  it("the same start time passes on to the stop update", () => {
    const w = startedWorld();
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    expect(callLog(w).filter((l) => l.startsWith("stop-install"))).toHaveLength(1);
  });
});

describe("upgrade-cell.sh: a one-hop cell gives the shape no stop (#2118)", () => {
  it("hands the shape's assert step an empty UPGRADE_CELL_STOP_VERSION", () => {
    const w = buildWorld();
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    const lines = readFileSync(`${w.calls}.shape-env`, "utf8").split("\n").filter(Boolean);
    const asserts = lines.filter((l) => l.startsWith("assert "));
    expect(asserts).toHaveLength(1);
    // Empty or unset both mean one hop.
    expect(asserts[0]).toMatch(/^assert stop=\[(unset)?\]$/);
  });
});

/*
 * #2152 part 1: a pass is reused, so in CI the test overrides are refused: a
 * pipeline started with one could print PASS without testing anything. Chosen
 * here: FAIL with assertion=test-override-refused, naming the variable, before
 * any step. curl fails in these worlds so that nothing reaches a real port.
 */
describe("upgrade-cell.sh: test overrides are refused in CI (#2152)", () => {
  const OVERRIDES = [
    "UPGRADE_CELL_OLD_INSTALLER", "UPGRADE_CELL_NEW_INSTALLER", "UPGRADE_CELL_SEED", "UPGRADE_CELL_SHAPES_DIR", "UPGRADE_CELL_OLD_TREE",
    "UPGRADE_CELL_TARGET", "UPGRADE_CELL_STOP_INSTALLER", "UPGRADE_CELL_STOP_TREE", "UPGRADE_CELL_SKIP_REGISTRY",
  ];
  // A CI world with only the named override set.
  const ciRun = (names, extra = {}) => {
    const w = buildWorld();
    exe(join(w.root, "bin", "curl"), "exit 1");
    const none = Object.fromEntries(OVERRIDES.map((name) => [name, undefined]));
    const some = Object.fromEntries(names.map((name) => [name, w.env[name] ?? join(w.root, "stop")]));
    return { w, r: runCell(w, { ...none, ...some, CI: "true", CI_PROJECT_DIR: w.work, RUNNER_TEMP: w.root, ...extra }) };
  };

  it.each(OVERRIDES)("refuses %s, running nothing", (name) => {
    const { w, r } = ciRun([name]);
    expect(r.status, r.all).toBe(1);
    expect(r.last).toMatch(/^upgrade-cell FAIL version=\S+ shape=plain step=\S+ assertion=test-override-refused detail="[^"\n]*"$/);
    expect(r.last).toContain(name);
    expect(callLog(w).filter((l) => !l.startsWith("docker compose"))).toEqual([]);
  });

  it("does not refuse a CI job that sets none of them", () => {
    const { r } = ciRun([]);
    expect(r.last).toMatch(/^upgrade-cell FAIL /); // the stand-in docker cannot load an image
    expect(r.all).not.toContain("test-override-refused");
  });
});
