import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/*
 * #2126: promote_stable runs promote-stable.sh, which calls verify-release-manifest.sh, which
 * needs `openssl dgst`. The job runs on an Alpine image, so openssl must be in its apk_add.
 * publish_channel, which calls the same verifier, installs it.
 */
const ci = readFileSync(new URL("../../.gitlab-ci.yml", import.meta.url), "utf8").split("\n");

// The text of one top-level job: from its `name:` line to the next top-level key.
function jobBlock(name) {
  const start = ci.findIndex((line) => line === `${name}:`);
  expect(start, `${name} is a top-level job in .gitlab-ci.yml`).toBeGreaterThanOrEqual(0);
  let end = start + 1;
  while (end < ci.length && !/^[A-Za-z_.][^\s:]*:/u.test(ci[end])) end += 1;
  return ci.slice(start, end);
}

const aptAdds = (block) => block.filter((line) => /^\s*-\s+apk_add\s/u.test(line));

describe("jobs that verify the release manifest install openssl (#2126)", () => {
  it.each([["promote_stable", "promote-stable.sh"], ["publish_channel", "publish-channel.sh"]])(
    "%s runs %s and its apk_add installs openssl",
    (job, scriptName) => {
      const block = jobBlock(job);
      expect(block.join("\n")).toContain(scriptName);
      const adds = aptAdds(block);
      expect(adds.length, `${job} has an apk_add line`).toBeGreaterThan(0);
      expect(adds.join("\n")).toMatch(/\bopenssl\b/u);
    },
  );
});
