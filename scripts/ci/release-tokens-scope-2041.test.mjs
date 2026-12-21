import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { jobBlock, jobBlocks, jobNamesOf } from "../test-support/gitlab-ci.mjs";

/*
 * #2041 (spec note 89757): the two release tokens are scoped to the
 * `release-tokens` environment, which only promote_stable names; every other
 * job that runs `pnpm install` either skips lifecycle scripts or runs the
 * install with both tokens stripped. fast, fast_docker and integration are
 * excluded (being replaced by the chunk jobs, #2128); nothing under ci/ is
 * read here.
 */
const EXCLUDED = new Set(["fast", "fast_docker", "integration"]);
const blocks = jobBlocks();
const jobs = jobNamesOf();
const releasing = readFileSync(new URL("../../docs/releasing.md", import.meta.url), "utf8");

const isComment = (line) => /^\s*#/u.test(line);
const STRIP = /env\s+(?:-u\s+\S+\s+)*-u\s+GHCR_PUBLISH_TOKEN\s+(?:-u\s+\S+\s+)*-u\s+GITLAB_RELEASE_TOKEN\b|env\s+(?:-u\s+\S+\s+)*-u\s+GITLAB_RELEASE_TOKEN\s+(?:-u\s+\S+\s+)*-u\s+GHCR_PUBLISH_TOKEN\b/u;

describe("release-tokens environment (#2041)", () => {
  it("promote_stable declares environment name release-tokens with action access", () => {
    const block = jobBlock("promote_stable");
    expect(block).toMatch(/^ {2}environment:\s*$/mu);
    const env = block.slice(block.search(/^ {2}environment:/mu));
    expect(env).toMatch(/^ {4}name:\s*release-tokens\s*$/mu);
    expect(env).toMatch(/^ {4}action:\s*access\s*$/mu);
  });

  it("no other job names release-tokens", () => {
    const naming = [...blocks]
      .filter(([name]) => name !== "promote_stable")
      .filter(([, body]) => body.split("\n").some((l) => !isComment(l) && /release-tokens/u.test(l)))
      .map(([name]) => name);
    expect(naming).toEqual([]);
  });

  it("launcher_install_compat strips both release tokens", () => {
    const body = jobBlock("launcher_install_compat");
    const stripping = body.split("\n").filter((l) => !isComment(l) && /\benv\b.*-u /u.test(l));
    expect(stripping.some((l) => /-u GHCR_PUBLISH_TOKEN\b/u.test(l) && /-u GITLAB_RELEASE_TOKEN\b/u.test(l))).toBe(true);
  });

  it("every pnpm install outside fast, fast_docker and integration has --ignore-scripts or strips both tokens", () => {
    const offenders = [];
    for (const [name, body] of blocks) {
      if (EXCLUDED.has(name) || name === "include") continue;
      for (const line of body.split("\n")) {
        if (isComment(line) || !/\bpnpm\s+(install|i)\b/u.test(line)) continue;
        if (/--ignore-scripts\b/u.test(line) || STRIP.test(line)) continue;
        offenders.push(`${name}: ${line.trim()}`);
      }
    }
    // The current offenders are listed in the failure message.
    expect(offenders).toEqual([]);
    expect(jobs).toContain("promote_stable");
  });

  it("docs/releasing.md scopes both tokens to release-tokens and marks them Protected", () => {
    const at = releasing.indexOf("- `GHCR_PUBLISH_TOKEN`");
    expect(at).toBeGreaterThan(-1);
    const section = releasing.slice(Math.max(0, at - 1500), at + 3000);
    expect(section).toContain("release-tokens");
    expect(section).toMatch(/Protected/u);
  });
});
