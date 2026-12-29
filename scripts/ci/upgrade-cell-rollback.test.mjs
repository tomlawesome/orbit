import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/*
 * scripts/ci/upgrade-cell-rollback.sh (#1987) with a blocked latest-3 (#2113,
 * Done-when 3): install v0.3.8, seed it (document and drawn preview), update
 * to the stop v0.3.10 with the stop's own installer, then the candidate's
 * update with its apply failing after migrations, as the latest-1 rollback
 * cell forces it. The rollback must leave v0.3.10's files and data: the stop's
 * image running and healthy, .env-orbit byte for byte the stop's, the stop's
 * scripts/ unchanged, and the document and preview read back. latest-1's
 * rollback cell is unchanged. Driven with fake installers, seed, shape, docker
 * and curl, in upgrade-cell.test.mjs's style; upgrade-versions.mjs is real.
 *
 * Chosen here (the spec leaves them open):
 *   - the script takes SLOT from the environment (latest-1 when unset); the
 *     verdict keeps shape=rollback, the artefact is upgrade-cells/<slot>-rollback.*;
 *   - a latest-3 whose release is not blocked prints a SKIP verdict naming #2113;
 *   - the stop's hop and its readback are upgrade-cell.sh's (step=stop:
 *     stop-update-exited-0, the seed's own id after it);
 *   - assertion stop-files-restored (step=assert): the folder's scripts/ is
 *     byte for byte the stop's after the rollback. latest-1 is not asked for it.
 *
 * Fakes: every installer writes .env-orbit (ORBIT_IMAGE=<repo>:<release>,
 * ORBIT_CONFIG_APPLIED_VERSION) and scripts/install.sh naming its release.
 * The candidate refuses while the folder is not on v0.3.10 or v0.3.4 (as the
 * real one does for a blocked release), else applies, takes one backup, fails
 * after migrations and rolls back (FAKE_ROLLBACK_LEAVES_FILES=1 leaves its own
 * scripts/install.sh, FAKE_ROLLBACK_KEEPS_ENV=1 its own .env-orbit). The seed's
 * readback fails with preview-readable after the stop's hop
 * (FAKE_LOSE_PREVIEW_ON_STOP=1) or after the rollback
 * (FAKE_LOSE_PREVIEW_ON_ROLLBACK=1). docker inspect reports .env-orbit's image.
 */
const cellScript = fileURLToPath(new URL("./upgrade-cell-rollback.sh", import.meta.url));

const CLAIM_CODE = "FAKE-CLAIM-CODE-7Q2X9";
const DIGEST = `sha256:${"a".repeat(64)}`;
const REPOSITORY = "orbit/candidate-fake";
const OLD_REPO = "ghcr.io/tomlawesome/orbit";
const BLOCKED = "v0.3.8";
const STOP = "v0.3.10";

const scratch = [];
function tmp() {
  const dir = mkdtempSync(join(tmpdir(), "orbit-upgrade-rollback-"));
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

// What an installer leaves in the folder for release $1.
const installs = (release) => `
mkdir -p "$UPGRADE_CELL_TARGET/scripts"
printf 'ORBIT_IMAGE=${OLD_REPO}:%s\\nORBIT_CONFIG_APPLIED_VERSION=%s\\n' "${release}" "${release}" > "$UPGRADE_CELL_TARGET/.env-orbit"
printf '# install.sh of %s\\n' "${release}" > "$UPGRADE_CELL_TARGET/scripts/install.sh"
cat > "$UPGRADE_CELL_TARGET/scripts/backup.sh" <<'BACKUP'
#!/usr/bin/env bash
printf 'backup.sh %s\\n' "$*" >> "\${CALLS:-/dev/null}"
[ "\${1:-}" != --verify ] || [ -f "\${2:-}" ]
BACKUP`;

function buildWorld() {
  const root = tmp();
  const bin = join(root, "bin");
  const fakes = join(root, "fakes");
  const shapes = join(root, "shapes");
  const oldTree = join(root, "old-tree");
  const stopTree = join(root, "stop-tree");
  const target = join(root, "target");
  const work = join(root, "work");
  for (const d of [bin, fakes, shapes, oldTree, stopTree, target, work]) mkdirSync(d, { recursive: true });
  const calls = join(root, "calls.log");
  writeFileSync(calls, "");
  const manifest = join(root, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ digest: DIGEST, image: { repository: `127.0.0.1:5000/${REPOSITORY}`, digest: DIGEST } }));

  exe(
    join(fakes, "old-install.sh"),
    `printf 'old-install %s | ORBIT_CHANNEL=%s\\n' "$*" "\${ORBIT_CHANNEL:-}" >> "$CALLS"
echo "claim code: ${CLAIM_CODE}"
${installs("$ORBIT_CHANNEL")}
exit 0`,
  );
  exe(
    join(fakes, "stop-install.sh"),
    `printf 'stop-install %s | ORBIT_CHANNEL=%s ORBIT_RELEASE_MANIFEST=%s\\n' "$*" "\${ORBIT_CHANNEL:-}" "\${ORBIT_RELEASE_MANIFEST-unset}" >> "$CALLS"
if [ "\${FAKE_FAIL_STOP:-0}" = 1 ]; then echo "stop update failed"; exit 5; fi
${installs("$ORBIT_CHANNEL")}
exit 0`,
  );
  exe(
    join(fakes, "candidate.sh"),
    `t="\${UPGRADE_CELL_TARGET:?}"
if ! grep -qxE "ORBIT_CONFIG_APPLIED_VERSION=(${STOP}|v0\\.3\\.4)" "$t/.env-orbit" 2>/dev/null; then
  printf 'new-install %s | refused\\n' "$*" >> "$CALLS"
  echo "phase=identity component=image state=failed reason=update-path action=abort"
  echo "Orbit installer: update to ${STOP} first with ORBIT_VERSION=${STOP} ./update.sh from this folder."
  exit 1
fi
printf 'new-install %s | ORBIT_CHANNEL=%s ORBIT_RELEASE_MANIFEST=%s\\n' "$*" "\${ORBIT_CHANNEL:-}" "\${ORBIT_RELEASE_MANIFEST:-}" >> "$CALLS"
saved="$(mktemp -d)"
cp -p "$t/.env-orbit" "$saved/env"; cp -p "$t/scripts/install.sh" "$saved/install.sh"
mkdir -p "$t/backups"; printf 'bundle\\n' > "$t/backups/orbit-20260101-000001.tar"
printf 'ORBIT_IMAGE=127.0.0.1:5000/${REPOSITORY}@${DIGEST}\\n' > "$t/.env-orbit"
printf '# install.sh of the candidate\\n' > "$t/scripts/install.sh"
echo "phase=apply component=migrations state=ok"
echo "phase=apply component=application state=failed reason=start-failed action=retry impact=rolled-back"
[ "\${FAKE_ROLLBACK_KEEPS_ENV:-0}" = 1 ] || cp -p "$saved/env" "$t/.env-orbit"
[ "\${FAKE_ROLLBACK_LEAVES_FILES:-0}" = 1 ] || cp -p "$saved/install.sh" "$t/scripts/install.sh"
rm -rf "$saved"
: > "$t/.rolled-back"
echo "update rollback result=complete files=restored containers=previous data=restored backup=backups/orbit-20260101-000001.tar"
exit 1`,
  );
  exe(
    join(fakes, "seed.sh"),
    `printf 'seed %s\\n' "$*" >> "$CALLS"
echo "claim code ${CLAIM_CODE}"
if [ "$1" = readback ]; then
  if [ -e "$2/.rolled-back" ]; then
    [ "\${FAKE_LOSE_PREVIEW_ON_ROLLBACK:-0}" != 1 ] || { echo "step=readback assertion=preview-readable detail=\\"the kept preview is gone\\""; exit 1; }
  elif grep -qx "ORBIT_CONFIG_APPLIED_VERSION=${STOP}" "$2/.env-orbit" 2>/dev/null && [ "\${FAKE_LOSE_PREVIEW_ON_STOP:-0}" = 1 ]; then
    echo "step=readback assertion=preview-readable detail=\\"the kept preview is gone\\""; exit 1
  fi
fi
exit 0`,
  );
  exe(join(shapes, "plain.sh"), `printf 'shape-plain %s\\n' "$*" >> "$CALLS"\nexit 0`);
  exe(
    join(bin, "docker"),
    `printf 'docker %s\\n' "$*" >> "$CALLS"
if [ "\${1:-}" = inspect ] && [ "\${2:-}" = orbit ]; then
  sed -n 's/^ORBIT_IMAGE=//p' "\${UPGRADE_CELL_TARGET:?}/.env-orbit" | tail -n 1
  exit 0
fi
[ "\${1:-}" = compose ] && exit 0
exit 1`,
  );
  exe(join(bin, "curl"), `echo '{"status":"ready","service":"orbit"}'`);

  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    CALLS: calls,
    SLOT: "latest-3",
    ORBIT_UPGRADE_SINCE: STOP,
    ORBIT_UPGRADE_SLOT_LATEST_1: STOP,
    ORBIT_UPGRADE_SLOT_LATEST_2: "v0.3.9",
    ORBIT_UPGRADE_SLOT_LATEST_3: BLOCKED,
    IMAGE_NAME: REPOSITORY,
    ORBIT_RELEASE_MANIFEST: manifest,
    UPGRADE_CELL_OLD_INSTALLER: join(fakes, "old-install.sh"),
    UPGRADE_CELL_NEW_INSTALLER: join(fakes, "candidate.sh"),
    UPGRADE_CELL_STOP_INSTALLER: join(fakes, "stop-install.sh"),
    UPGRADE_CELL_SKIP_REGISTRY: "1",
    UPGRADE_CELL_SEED: join(fakes, "seed.sh"),
    UPGRADE_CELL_SHAPES_DIR: shapes,
    UPGRADE_CELL_OLD_TREE: oldTree,
    UPGRADE_CELL_STOP_TREE: stopTree,
    UPGRADE_CELL_TARGET: target,
  };
  return { root, work, calls, target, env };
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
const artefact = (w, ext, slot) => join(w.work, "upgrade-cells", `${slot}-rollback.${ext}`);
const names = (w) => callLog(w).map((l) => l.split(" ").slice(0, 2).join(" "));

function expectOrder(w, order) {
  const seen = names(w);
  let from = 0;
  for (const step of order) {
    const at = seen.findIndex((n, i) => i >= from && n === step);
    expect(at, `${step} in ${seen.join(" | ")}`).toBeGreaterThanOrEqual(from);
    from = at + 1;
  }
}

function expectFail(r, w, { step, assertion, version = BLOCKED, slot = "latest-3" }) {
  expect(r.status, r.all).toBe(1);
  expect(r.last).toMatch(new RegExp(`^upgrade-cell FAIL version=${version} shape=rollback step=${step} assertion=${assertion} detail="[^"\\n]*"$`));
  expect(verdictLines(r)).toHaveLength(1);
  expect(readFileSync(artefact(w, "line", slot), "utf8").trimEnd()).toBe(r.last);
  expect(r.all).not.toContain(CLAIM_CODE);
}

describe("upgrade-cell-rollback.sh: latest-1 is unchanged (#2113)", () => {
  // A guard on the fakes and on Done-when 5: it passes before and after the change.
  it("rolls latest-1 back in one hop, with no stop, and passes under upgrade-cells/latest-1-rollback", () => {
    const w = buildWorld();
    const r = runCell(w, { SLOT: "latest-1", ORBIT_UPGRADE_SLOT_LATEST_1: "v0.3.4" });
    expect(r.status, r.all).toBe(0);
    expect(r.last).toMatch(/^upgrade-cell PASS version=v0\.3\.4 shape=rollback seconds=\d+$/);
    expect(callLog(w).filter((l) => l.startsWith("stop-install"))).toEqual([]);
    expect(readFileSync(artefact(w, "line", "latest-1"), "utf8").trimEnd()).toBe(r.last);
  });
});

describe("upgrade-cell-rollback.sh: rollback onto the stop, a blocked latest-3 (#2113)", () => {
  it("installs v0.3.8, seeds, updates to v0.3.10, reads back, fails the candidate's update, rolls back and passes", () => {
    const w = buildWorld();
    const r = runCell(w);
    expect(r.status, r.all).toBe(0);
    expect(r.last).toMatch(/^upgrade-cell PASS version=v0\.3\.8 shape=rollback seconds=\d+$/);
    expect(verdictLines(r)).toHaveLength(1);
    expectOrder(w, [
      "old-install --plain",
      "seed seed",
      "shape-plain after_install",
      "stop-install --plain",
      "seed readback",
      "new-install --plain",
      "seed readback",
      "backup.sh --verify",
    ]);
    const log = callLog(w);
    expect(log.find((l) => l.startsWith("old-install"))).toContain(`ORBIT_CHANNEL=${BLOCKED}`);
    expect(log.find((l) => l.startsWith("stop-install"))).toBe(`stop-install --plain --update | ORBIT_CHANNEL=${STOP} ORBIT_RELEASE_MANIFEST=unset`);
    // The candidate's applied attempt is made from the stop, with the candidate's update environment.
    const applied = log.filter((l) => l.startsWith("new-install") && !l.endsWith("| refused"));
    expect(applied).toHaveLength(1);
    expect(applied[0]).toContain("--plain --update");
    expect(applied[0]).toContain("ORBIT_CHANNEL=preview");
    expect(readFileSync(artefact(w, "line", "latest-3"), "utf8").trimEnd()).toBe(r.last);
    const xml = readFileSync(artefact(w, "xml", "latest-3"), "utf8");
    expect(xml).toContain('name="v0.3.8/rollback"');
    expect(xml).not.toContain("<failure");
    expect(r.all).not.toContain(CLAIM_CODE);
    // v0.3.10's files and data are what the rollback left.
    expect(readFileSync(join(w.target, ".env-orbit"), "utf8")).toContain(`ORBIT_CONFIG_APPLIED_VERSION=${STOP}`);
    expect(readFileSync(join(w.target, "scripts", "install.sh"), "utf8")).toContain(STOP);
  });

  it("a rollback that leaves the candidate's image and .env-orbit: step=assert previous-image-running", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_ROLLBACK_KEEPS_ENV: "1" });
    expectFail(r, w, { step: "assert", assertion: "previous-image-running" });
  });

  it("a rollback that leaves the candidate's scripts: step=assert stop-files-restored", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_ROLLBACK_LEAVES_FILES: "1" });
    expectFail(r, w, { step: "assert", assertion: "stop-files-restored" });
  });

  it("a preview lost by the rollback: step=assert with the seed's id, preview-readable", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_LOSE_PREVIEW_ON_ROLLBACK: "1" });
    expectFail(r, w, { step: "assert", assertion: "preview-readable" });
  });

  it("a preview lost on the stop's hop: step=stop preview-readable, the candidate never applies", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_LOSE_PREVIEW_ON_STOP: "1" });
    expectFail(r, w, { step: "stop", assertion: "preview-readable" });
    expect(callLog(w).filter((l) => l.startsWith("new-install") && !l.endsWith("| refused"))).toEqual([]);
  });

  it("the stop's update failing: step=stop stop-update-exited-0, the candidate never applies", () => {
    const w = buildWorld();
    const r = runCell(w, { FAKE_FAIL_STOP: "1" });
    expectFail(r, w, { step: "stop", assertion: "stop-update-exited-0" });
    expect(callLog(w).filter((l) => l.startsWith("new-install") && !l.endsWith("| refused"))).toEqual([]);
  });

  it("a latest-3 that is not a blocked starting release: SKIP naming #2113, nothing installed", () => {
    const w = buildWorld();
    const r = runCell(w, { ORBIT_UPGRADE_SLOT_LATEST_3: "v0.3.7" });
    expect(r.status, r.all).toBe(0);
    expect(r.last).toMatch(/^upgrade-cell SKIP version=v0\.3\.7 shape=rollback reason="[^"]*#2113[^"]*"$/);
    expect(verdictLines(r)).toHaveLength(1);
    expect(callLog(w).filter((l) => !l.startsWith("docker"))).toEqual([]);
    expect(existsSync(artefact(w, "line", "latest-3"))).toBe(true);
  });

  it("hands the failing fixture a manifest with the stop, not the blocked release, in updateFrom and the newest releases in releases", () => {
    const w = buildWorld();
    exe(
      join(w.root, "bin", "docker"),
      `printf 'docker %s\\n' "$*" >> "$CALLS"
case "$1" in
  load|tag|push|rmi) exit 0 ;;
  build) cat >/dev/null; exit 0 ;;
  run) printf '%s\\n' "$(printf 'c%.0s' $(seq 1 64))"; exit 0 ;;
  compose) exit 0 ;;
  inspect) sed -n 's/^ORBIT_IMAGE=//p' "$UPGRADE_CELL_TARGET/.env-orbit" | tail -n 1; exit 0 ;;
  image) case "$*" in
    *"{{.Id}}"*) echo "sha256:${"d".repeat(64)}" ;;
    *) echo "127.0.0.1:5000/${REPOSITORY}@${DIGEST}" ;;
  esac; exit 0 ;;
esac
exit 1`,
    );
    exe(join(w.root, "bin", "sleep"), "exit 0");
    const seen = join(w.root, "seen-manifest.json");
    exe(
      join(w.root, "fakes", "candidate.sh"),
      `printf 'new-install %s | manifest\\n' "$*" >> "$CALLS"; cp "$ORBIT_RELEASE_MANIFEST" "${seen}"; exit 1`,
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
      expect(m.updateFrom).toContain(STOP);
      expect(m.updateFrom).not.toContain(BLOCKED);
      expect(m.releases.slice(0, 3)).toEqual([STOP, "v0.3.9", BLOCKED]);
      // The fixture is published from the stop, after the stop's hop.
      expectOrder(w, ["stop-install --plain", "new-install --plain"]);
    } finally {
      rmSync(generated, { force: true });
    }
  });
});

/*
 * #2152 part 1: a pass is reused, so in CI the test overrides are refused: a
 * pipeline started with one could print PASS without testing anything. Chosen
 * here: FAIL with assertion=test-override-refused, naming the variable, before
 * any step. curl fails in these worlds so that nothing reaches a real port.
 */
describe("upgrade-cell-rollback.sh: test overrides are refused in CI (#2152)", () => {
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
    expect(r.last).toMatch(/^upgrade-cell FAIL version=\S+ shape=rollback step=\S+ assertion=test-override-refused detail="[^"\n]*"$/);
    expect(r.last).toContain(name);
    expect(callLog(w).filter((l) => !l.startsWith("docker compose"))).toEqual([]);
  });

  it("does not refuse a CI job that sets none of them", () => {
    const { r } = ciRun([]);
    expect(r.last).toMatch(/^upgrade-cell FAIL /); // the stand-in docker cannot load an image
    expect(r.all).not.toContain("test-override-refused");
  });

  it("does not skip for ORBIT_UPGRADE_MATRIX=false", () => {
    const r = runCell(buildWorld(), { SLOT: "latest-1", ORBIT_UPGRADE_SLOT_LATEST_1: "v0.3.4", ORBIT_UPGRADE_MATRIX: "false" });
    expect(r.last).toMatch(/^upgrade-cell PASS /);
  });
});
