// #2089: the WebKit phone rig runs in its own nightly job, `rig_webkit_phone`,
// split five ways, and `rig_webkit` runs the desktop project only. No `timeout:`
// changes. The pipeline file is read as text, one top-level block per job.
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");
const pipeline = read(".gitlab-ci.yml");
const pkg = JSON.parse(read("web/package.json"));
const inputs = JSON.parse(read("scripts/ci/job-inputs.json"));

// A job's block: from `name:` at column 0 to the next top-level key or comment line.
const block = (name) => {
  const start = pipeline.search(new RegExp(`^${name}:\\s*$`, "mu"));
  if (start < 0) return null;
  const rest = pipeline.slice(start + name.length + 1);
  const end = rest.search(/^[^\s#-]/mu);
  return end < 0 ? rest : rest.slice(0, end);
};
// The lines of the block that are not comments.
const code = (name) =>
  (block(name) ?? "")
    .split("\n")
    .filter((l) => !/^\s*#/u.test(l))
    .join("\n");
const field = (name, key) => code(name).match(new RegExp(`^ {2}${key}:[ \\t]*(.*)$`, "mu"))?.[1]?.trim();
// `rules:` value: an alias on the key line, or the indented list under it.
const rules = (name) => {
  const text = code(name);
  const m = text.match(/^ {2}rules:[ \t]*(.*)\n((?: {4}.*\n|\s*\n)*)/mu);
  return m ? `${m[1].trim()}|${m[2].trimEnd()}` : null;
};
const image = (name) => code(name).match(/^ {2}image:\n((?: {4}.*\n)+)/mu)?.[1];
const projectsIn = (command) => [...command.matchAll(/--project[= ]([\w-]+)/gu)].map((m) => m[1]);

// The Playwright projects a job's script selects, following `pnpm ... <script>`
// (and `npm run <script>`) into web/package.json.
const selected = (name) => {
  const found = new Set();
  const lines = code(name).split("\n");
  const seen = new Set();
  const visit = (cmd) => {
    for (const p of projectsIn(cmd)) found.add(p);
    for (const m of cmd.matchAll(/(?:orbit-web|--prefix web|npm run|pnpm run)\s+(?:run\s+)?([\w:.-]+)/gu)) {
      const script = m[1];
      if (pkg.scripts[script] && !seen.has(script)) {
        seen.add(script);
        visit(pkg.scripts[script]);
      }
    }
  };
  for (const l of lines) if (/rig|playwright|webkit/u.test(l) && !/^\s*#/u.test(l)) visit(l);
  return [...found].sort();
};

describe("#2089 rig_webkit_phone job", () => {
  it("exists as a top-level job", () => {
    expect(block("rig_webkit_phone"), "rig_webkit_phone is defined in .gitlab-ci.yml").not.toBeNull();
  });

  it("is split into 5 parts", () => {
    expect(field("rig_webkit_phone", "parallel")).toBe("5");
  });

  it("has the same rules, image, tags, resource group, needs and stage as rig_webkit", () => {
    expect(block("rig_webkit_phone")).not.toBeNull();
    expect(rules("rig_webkit_phone")).toBe(rules("rig_webkit"));
    expect(rules("rig_webkit")).toContain("rig_nightly_rules");
    expect(image("rig_webkit_phone")).toBe(image("rig_webkit"));
    for (const key of ["stage", "tags", "needs"]) {
      expect(field("rig_webkit_phone", key), key).toBe(field("rig_webkit", key));
    }
  });

  it("admits itself to its lane under its own name", () => {
    expect(code("rig_webkit_phone")).toContain("orbit_lane_admits rig_webkit_phone || exit 0");
    expect(code("rig_webkit")).toContain("orbit_lane_admits rig_webkit || exit 0");
  });

  it("keeps the reuse gate, reuse evidence, blob report, artifacts and non-blocking quarantine step", () => {
    const text = code("rig_webkit_phone");
    expect(text).toContain("*reuse_gate");
    expect(text).toContain("*reuse_evidence");
    expect(text).toContain("PWTEST_BLOB_DO_NOT_REMOVE=1");
    expect(text).toContain("touch .quarantine-failed");
    expect(text).toContain("exit 3");
    expect(text).toContain("web/blob-report/");
    expect(text).toContain("ci-evidence/");
    expect(text).toContain("web/test-results/");
    expect(code("rig_webkit_phone")).toMatch(/allow_failure:\s*\n\s+exit_codes:\s*\n\s+- 3/u);
  });

  it("has the same time limit as rig_webkit, and that limit is the 20m of this head", () => {
    expect(field("rig_webkit", "timeout")).toBe("20m");
    expect(field("rig_webkit_phone", "timeout")).toBe(field("rig_webkit", "timeout"));
    expect(field("rig_webkit_phone", "timeout")).toBe("20m");
  });

  it("runs only the phone project; rig_webkit runs only the desktop project", () => {
    expect(selected("rig_webkit_phone")).toEqual(["rig-webkit-phone"]);
    expect(selected("rig_webkit")).toEqual(["rig-webkit-desktop"]);
  });

  it("runs its quarantine step on the phone project only", () => {
    const quarantine = code("rig_webkit_phone")
      .split("\n")
      .filter((l) => l.includes("PWTEST_BLOB_DO_NOT_REMOVE=1"))
      .join("\n");
    expect(quarantine).not.toBe("");
    // The quarantine line's own package script, not the job's main command.
    const projectsOf = (job) => {
      const line = code(job)
        .split("\n")
        .find((l) => l.includes("PWTEST_BLOB_DO_NOT_REMOVE=1"));
      const script = line?.match(/pnpm --filter orbit-web (\S+:quarantine)/u)?.[1];
      return [...(pkg.scripts[script] ?? "").matchAll(/--project=(\S+)/gu)].map((m) => m[1]);
    };
    expect(projectsOf("rig_webkit_phone")).toEqual(["rig-webkit-phone"]);
    expect(projectsOf("rig_webkit")).toEqual(["rig-webkit-desktop"]);
  });
});

describe("#2089 reuse evidence and report wiring", () => {
  it("has a job-inputs entry for rig_webkit_phone shaped like rig_webkit's, with 5 shards", () => {
    expect(inputs.jobs.rig_webkit_phone, "entry in scripts/ci/job-inputs.json").toBeDefined();
    const { shards: phoneShards, ...phone } = inputs.jobs.rig_webkit_phone;
    const { shards: _deskShards, ...desktop } = inputs.jobs.rig_webkit;
    expect(phone).toEqual(desktop);
    expect(phoneShards).toBe(5);
  });

  it("lists rig_webkit_phone in the browser report's needs, next to rig_webkit", () => {
    const needs = code("browser_report");
    expect(needs).toMatch(/- job: rig_webkit\n\s+artifacts: true\n\s+optional: true/u);
    expect(needs).toMatch(/- job: rig_webkit_phone\n\s+artifacts: true\n\s+optional: true/u);
  });
});

describe("#2089 things that stay as they are", () => {
  it("rig:webkit still runs both WebKit projects locally", () => {
    expect(projectsIn(pkg.scripts["rig:webkit"]).sort()).toEqual(["rig-webkit-desktop", "rig-webkit-phone"]);
  });

  it("rig:webkit:quarantine still names both WebKit projects", () => {
    expect(projectsIn(pkg.scripts["rig:webkit:quarantine"]).sort()).toEqual(["rig-webkit-desktop", "rig-webkit-phone"]);
  });

  it("rig_webkit keeps its 20m time limit literal", () => {
    expect(field("rig_webkit", "timeout")).toBe("20m");
  });
});
