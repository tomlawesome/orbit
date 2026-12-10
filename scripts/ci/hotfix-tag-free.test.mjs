import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// A namespace import: a missing export fails the one test that reads it, not the file.
import * as readiness from "../release-readiness.mjs";
import { jobBlock } from "../test-support/gitlab-ci.mjs";

/*
 * #2066: `hotfix_tag_free` computes the version with
 * `calculate-version.mjs --channel hotfix` and fails when that GitLab tag
 * already exists, reusing the tag-free check's code from
 * scripts/release-readiness.mjs: exported, never copied.
 *
 * Assumed, since the issue names no signature: the export is
 * `checkTagFree(tag, lookups)`, async, answering { ok, message } like the
 * readiness checks, asking `lookups.tagExists(tag)`.
 */
const readinessSource = readFileSync(new URL("../release-readiness.mjs", import.meta.url), "utf8");

describe("the exported tag-free check (#2066)", () => {
  it("is exported by release-readiness.mjs", () => {
    expect(typeof readiness.checkTagFree).toBe("function");
  });

  it("fails, naming the tag, when the tag already exists", async () => {
    const asked = [];
    const verdict = await readiness.checkTagFree("v1.2.4-hotfix.1", {
      tagExists: async (tag) => {
        asked.push(tag);
        return true;
      },
    });
    expect(asked).toEqual(["v1.2.4-hotfix.1"]);
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain("v1.2.4-hotfix.1");
  });

  it("passes, naming the tag, when the tag is free", async () => {
    const verdict = await readiness.checkTagFree("v1.2.4-hotfix.1", { tagExists: async () => false });
    expect(verdict.ok).toBe(true);
    expect(verdict.message).toContain("v1.2.4-hotfix.1");
  });

  it("is the check release_readiness itself runs: one copy of the code, not two", () => {
    // The definition plus at least one call from the "tag-free" check.
    const mentions = readinessSource.match(/\bcheckTagFree\b/gu) ?? [];
    expect(mentions.length).toBeGreaterThanOrEqual(2);
    expect(readinessSource).toMatch(/export (async )?function checkTagFree|export const checkTagFree/u);
  });
});

describe("the hotfix_tag_free job (#2066)", () => {
  const block = () => jobBlock("hotfix_tag_free");

  it("computes the version with calculate-version.mjs --channel hotfix", () => {
    expect(block()).toMatch(/calculate-version\.mjs\s+--channel\s+hotfix/u);
  });

  it("calls the exported check from release-readiness.mjs, with that version", () => {
    expect(block()).toMatch(/release-readiness\.mjs/u);
    expect(block()).toMatch(/checkTagFree/u);
  });

  it("does not copy the tag lookup: no ls-remote of tags or tag API call of its own", () => {
    expect(block()).not.toMatch(/ls-remote|refs\/tags|repository\/tags/u);
  });
});
