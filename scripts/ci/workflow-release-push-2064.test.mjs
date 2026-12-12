import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { pipelineOf } from "../test-support/ci-simulate.mjs";
import { readCi } from "../test-support/gitlab-ci.mjs";

/*
 * #2064: a push to `preview`, `main` or `hotfix/*` always starts its push
 * pipeline, whatever merge requests are open from that branch (a back-merge
 * preview -> dev is one). The pipeline and its jobs equal the same push with
 * no open merge request. A working-branch push with an open MR starts none;
 * a `dev` push is unchanged; merge-request pipelines are unchanged.
 *
 * The helpers below (loadYaml, mergedYaml, tokenize, evaluate, workflowEnv,
 * jobsIn, push) are a copy of those in batch-intake-spec.test.mjs, which does
 * not export them. The evaluator already supports ==, != , =~ and !~.
 * The first describe is local only: it calls GitLab's lint API
 * (ORBIT_SKIP_GITLAB_LINT=1 skips). The second runs in CI too, on the local
 * simulator.
 */
const SKIP = process.env.ORBIT_SKIP_GITLAB_LINT === "1" || process.env.CI === "true";
const ROOT = new URL("../../", import.meta.url).pathname;
const FILE = process.env.ORBIT_CI_FILE ?? join(ROOT, ".gitlab-ci.yml");
const LINT_REF = process.env.ORBIT_LINT_REF ?? "dev";

function loadYaml() {
  const dir = join(ROOT, "node_modules/.pnpm");
  const found = existsSync(dir) ? readdirSync(dir).find((d) => d.startsWith("yaml@")) : undefined;
  if (!found) throw new Error("no yaml package in node_modules/.pnpm");
  return createRequire(join(dir, found, "node_modules/")).call(null, join(dir, found, "node_modules/yaml"));
}

function mergedYaml(content, dir) {
  const out = execFileSync(
    "gl",
    ["api", `projects/49/ci/lint?dry_run=true&include_merged_yaml=true&ref=${LINT_REF}`, "-X", "POST", "-F", `content=@${content}`],
    { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const body = JSON.parse(out);
  // A push to the ref may legitimately create no pipeline; any other error is a real one.
  const real = (body.errors ?? []).filter((e) => !/did not run/.test(e));
  if (real.length > 0 || !body.merged_yaml) throw new Error(`lint refused: ${JSON.stringify(body.errors)}`);
  return loadYaml().parse(body.merged_yaml);
}

// ---- GitLab rules:if expression evaluator (the subset Orbit uses) ----

// ---- GitLab rules:if expression evaluator (copy) ----
function tokenize(src) {
  const re = /\s*(&&|\|\||==|!=|=~|!~|\(|\)|\$[A-Za-z_][A-Za-z0-9_]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\/(?:[^/\\]|\\.)*\/[a-z]*|null)/y;
  const out = [];
  let i = 0;
  while (i < src.trim().length + (src.length - src.trimStart().length)) {
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) { if (src.slice(i).trim() === "") break; throw new Error(`cannot tokenize ${src} at ${i}`); }
    out.push(m[1]);
    i = re.lastIndex;
  }
  return out;
}
function evaluate(expr, env) {
  const t = tokenize(expr);
  let p = 0;
  const val = (tok) => {
    if (tok === "null") return null;
    if (tok[0] === "$") { const v = env[tok.slice(1)]; return v === undefined || v === "" ? null : v; }
    if (tok[0] === '"' || tok[0] === "'") return tok.slice(1, -1);
    const k = tok.lastIndexOf("/");
    return new RegExp(tok.slice(1, k), tok.slice(k + 1));
  };
  function primary() {
    if (t[p] === "(") { p++; const v = or(); p++; return v; }
    const left = val(t[p++]);
    const op = t[p];
    if (["==", "!=", "=~", "!~"].includes(op)) {
      p++;
      const right = val(t[p++]);
      if (op === "==") return left === right;
      if (op === "!=") return left !== right;
      const hit = left !== null && right.test(left);
      return op === "=~" ? hit : !hit;
    }
    return left !== null;
  }
  function and() { let v = primary(); while (t[p] === "&&") { p++; const r = primary(); v = v && r; } return v; }
  function or() { let v = and(); while (t[p] === "||") { p++; const r = and(); v = v || r; } return v; }
  const result = or();
  if (p !== t.length) throw new Error(`trailing tokens in ${expr}`);
  return result;
}

const flat = (rules) => (rules ?? []).flat(Infinity);
// `changes`/`exists` cannot be replayed; both file versions are treated alike.
const matches = (rule, env) => (rule.if === undefined ? true : evaluate(String(rule.if), env));

function workflowEnv(ci, env) {
  const rules = flat(ci.workflow?.rules);
  const out = { ...env };
  for (const rule of rules) {
    if (!matches(rule, out)) continue;
    if (rule.when === "never") return null;
    Object.assign(out, rule.variables ?? {});
    return out;
  }
  return null;
}
const isJob = (name, def) => !name.startsWith(".") && def && typeof def === "object" && ("script" in def || "trigger" in def);
function jobsIn(ci, env) {
  const wf = workflowEnv(ci, env);
  if (wf === null) return null;
  const names = [];
  for (const [name, def] of Object.entries(ci)) {
    if (!isJob(name, def)) continue;
    const rules = flat(def.rules);
    if (rules.length === 0) { names.push(name); continue; }
    const hit = rules.find((r) => matches(r, wf));
    if (hit && hit.when !== "never") names.push(name);
  }
  return { env: wf, jobs: names.sort() };
}
const push = (branch, open = false) => ({
  CI_PIPELINE_SOURCE: "push",
  CI_COMMIT_BRANCH: branch,
  ...(open ? { CI_OPEN_MERGE_REQUESTS: "orbit!1" } : {}),
});


describe.skipIf(SKIP)("#2064 release pushes start a pipeline with a back-merge open", () => {
  let ci;
  beforeAll(() => {
    ci = mergedYaml(FILE, ROOT);
  });

  it.each(["preview", "main", "hotfix/urgent-1"])(
    "push to %s with an open merge request admits a pipeline with the same jobs as without",
    (branch) => {
      const without = jobsIn(ci, push(branch, false));
      const withOpen = jobsIn(ci, push(branch, true));
      expect(without).not.toBeNull();
      expect(without.jobs.length).toBeGreaterThan(0);
      expect(withOpen).not.toBeNull();
      expect(withOpen.jobs).toEqual(without.jobs);
    },
  );

  it("push to preview with an open merge request includes record_image", () => {
    const withOpen = jobsIn(ci, push("preview", true));
    expect(withOpen).not.toBeNull();
    expect(withOpen.jobs).toContain("record_image");
  });

  it("push to a working branch with an open merge request starts no pipeline", () => {
    expect(jobsIn(ci, push("fix/x", true))).toBeNull();
  });

  it("push to dev behaves the same with and without an open merge request", () => {
    const without = jobsIn(ci, push("dev", false));
    const withOpen = jobsIn(ci, push("dev", true));
    expect(withOpen === null).toBe(without === null);
    expect(withOpen?.jobs ?? null).toEqual(without?.jobs ?? null);
  });
});

/*
 * The cases above need GitLab's lint API, so they never run in CI. These run
 * everywhere: the same rules through the local simulator, with
 * CI_OPEN_MERGE_REQUESTS set, which no shared simulated event sets.
 */
describe("#2064 release pushes with an open merge request, simulated", () => {
  const text = readCi();
  const templates = [
    readFileSync(new URL("../test-support/fixtures/backmerge-skip-v1-ci-template.yml", import.meta.url), "utf8"),
    readFileSync(new URL("../test-support/fixtures/dev-landing-v1-ci-template.yml", import.meta.url), "utf8"),
  ];
  const run = (env) => pipelineOf(env, text, templates);

  it.each(["preview", "main", "hotfix/urgent-1"])("push to %s with an open merge request starts the same pipeline as without", (branch) => {
    const without = run(push(branch, false));
    const withOpen = run(push(branch, true));
    expect(without.pipeline).toBe(true);
    expect(Object.keys(without.jobs).length).toBeGreaterThan(0);
    expect(withOpen.pipeline).toBe(true);
    expect(withOpen.jobs).toEqual(without.jobs);
  });

  // Not a check of the open-MR guard: the working-branch push rule refuses
  // this push with or without a merge request. Only that the outcome stays.
  it("push to an ordinary branch with an open merge request still starts no pipeline", () => {
    expect(run(push("fix/x", true))).toEqual({ pipeline: false });
  });

  // The check of the open-MR guard itself: a pipeline started by hand on a
  // working branch runs with no merge request open, so only the guard can
  // refuse it once one is.
  it("a hand-started pipeline on an ordinary branch with an open merge request starts nothing", () => {
    const api = (open) => ({ ...push("fix/x", open), CI_PIPELINE_SOURCE: "api" });
    expect(run(api(false)).pipeline).toBe(true);
    expect(run(api(true))).toEqual({ pipeline: false });
  });
});
