import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FAKE_TOKEN, FakeGithub, runScript, sha256 } from "../test-support/fake-github.mjs";
import { PROCESS_TEST_TIMEOUT_MS } from "../process-budget.mjs";

vi.setConfig({ testTimeout: PROCESS_TEST_TIMEOUT_MS });

/*
 * #2127/#2128 (item 2): on an empty back-merge and on a promoted hotfix GitLab
 * tells GitHub that nothing is to be published. handoff-already-published.sh
 * hands over one file, already-published.json, through the unchanged
 * github-upload-handoff.sh: {"commit": <ORBIT_COMMIT>, "alreadyPublished":
 * true}. It needs GITHUB_HANDOFF_TOKEN, GITHUB_HANDOFF_REPO, ORBIT_COMMIT and
 * ORBIT_PIPELINE_URL, and a missing one fails it, by name. A failed upload
 * fails it. Driven the way github-upload-handoff.test.mjs drives its script.
 */
const DECOY_REPOSITORY = "decoy-owner/orbit-itself";
const SCRIPT = new URL("./handoff-already-published.sh", import.meta.url).pathname;
const COMMIT = "a".repeat(39) + "b";
const TAG = `handoff-${COMMIT}`;
const PIPELINE_URL = "https://gitlab.example/ai/orbit/-/pipelines/1";
const FILE = "already-published.json";

let fake;
beforeEach(async () => {
  fake = await new FakeGithub().start();
});
afterEach(async () => {
  await fake.stop();
});

function tell({ token = FAKE_TOKEN, extra = {} } = {}) {
  const env = {
    GITHUB_API_URL: fake.apiUrl,
    GITHUB_UPLOADS_URL: fake.uploadsUrl,
    GITHUB_HANDOFF_REPO: fake.repository,
    // Orbit's own repository: the handoff must never go there.
    GITHUB_REPOSITORY: DECOY_REPOSITORY,
    ORBIT_COMMIT: COMMIT,
    ORBIT_PIPELINE_URL: PIPELINE_URL,
    ...extra,
  };
  if (token !== null) env.GITHUB_HANDOFF_TOKEN = token;
  for (const [key, value] of Object.entries(env)) if (value === null) delete env[key];
  return runScript(SCRIPT, env);
}

describe("handoff-already-published.sh", () => {
  const publishes = () => fake.requests.filter((r) => r.method === "PATCH" && r.json?.draft === false);

  it("publishes a release named for the commit that holds already-published.json and handoff-complete.json, nothing else", async () => {
    const result = await tell();
    expect(result.status, result.stderr).toBe(0);
    expect(fake.releases).toHaveLength(1);
    const [release] = fake.releases;
    expect(release.tag_name).toBe(TAG);
    expect(release.draft).toBe(false);
    expect(release.assets.map((a) => a.name).sort()).toEqual([FILE, "handoff-complete.json"]);
    expect(publishes()).toHaveLength(1);
    // handoff-complete.json goes up last, and the release is published after it.
    expect(fake.uploads.at(-1).name).toBe("handoff-complete.json");
    expect(publishes()[0].seq).toBeGreaterThan(fake.uploads.at(-1).seq);
  });

  it("the file holds exactly the commit and alreadyPublished true", async () => {
    const result = await tell();
    expect(result.status, result.stderr).toBe(0);
    const file = fake.releases[0].assets.find((a) => a.name === FILE);
    expect(JSON.parse(file.content.toString("utf8"))).toEqual({ commit: COMMIT, alreadyPublished: true });
  });

  it("handoff-complete.json is for the commit and the pipeline, and lists the file once with its sha256 and size", async () => {
    const result = await tell();
    expect(result.status, result.stderr).toBe(0);
    const release = fake.releases[0];
    const file = release.assets.find((a) => a.name === FILE);
    const doc = JSON.parse(release.assets.find((a) => a.name === "handoff-complete.json").content.toString("utf8"));
    expect(doc.commit).toBe(COMMIT);
    expect(doc.pipelineUrl).toBe(PIPELINE_URL);
    expect(doc.assets).toEqual([{ name: FILE, sha256: sha256(file.content), size: file.content.length }]);
  });

  it("sends every request to GITHUB_HANDOFF_REPO, never prints the token, and sends it only with authorised requests", async () => {
    const result = await tell();
    expect(result.status, result.stderr).toBe(0);
    expect(fake.outsideRepository()).toEqual([]);
    expect(fake.requests.some((r) => r.path.includes(DECOY_REPOSITORY))).toBe(false);
    expect(result.stdout + result.stderr).not.toContain(FAKE_TOKEN);
    expect(fake.requests.every((r) => r.authorized)).toBe(true);
  });

  it("run again for the same commit (a retried job) leaves one published release", async () => {
    expect((await tell()).status).toBe(0);
    const second = await tell();
    expect(second.status, second.stderr).toBe(0);
    const mine = fake.releases.filter((r) => r.tag_name === TAG);
    expect(mine).toHaveLength(1);
    expect(mine[0].draft).toBe(false);
    expect(mine[0].assets.map((a) => a.name).sort()).toEqual([FILE, "handoff-complete.json"]);
  });

  it.each([
    ["GITHUB_HANDOFF_TOKEN", { token: null }],
    ["GITHUB_HANDOFF_REPO", { extra: { GITHUB_HANDOFF_REPO: null } }],
    ["ORBIT_COMMIT", { extra: { ORBIT_COMMIT: null } }],
    ["ORBIT_PIPELINE_URL", { extra: { ORBIT_PIPELINE_URL: null } }],
  ])("fails naming %s when it is missing, before any request", async (name, options) => {
    const result = await tell(options);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(name);
    expect(fake.requests).toEqual([]);
    expect(fake.releases).toEqual([]);
  });

  it.each([
    ["GITHUB_HANDOFF_TOKEN", { token: "" }],
    ["GITHUB_HANDOFF_REPO", { extra: { GITHUB_HANDOFF_REPO: "" } }],
    ["ORBIT_COMMIT", { extra: { ORBIT_COMMIT: "" } }],
    ["ORBIT_PIPELINE_URL", { extra: { ORBIT_PIPELINE_URL: "" } }],
  ])("fails naming %s when it is empty, before any request", async (name, options) => {
    const result = await tell(options);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(name);
    expect(fake.requests).toEqual([]);
  });

  it("a failed upload fails the script, and nothing is published", async () => {
    fake.failWhen = (r) => (r.assetName === FILE ? 500 : undefined);
    const result = await tell();
    expect(result.status).not.toBe(0);
    expect(publishes()).toEqual([]);
    expect(fake.releases.every((r) => r.draft)).toBe(true);
    expect(result.stdout + result.stderr).not.toContain(FAKE_TOKEN);
  });

  it("a failed upload of handoff-complete.json fails the script, and nothing is published", async () => {
    fake.failWhen = (r) => (r.assetName === "handoff-complete.json" ? 500 : undefined);
    const result = await tell();
    expect(result.status).not.toBe(0);
    expect(publishes()).toEqual([]);
  });
});
