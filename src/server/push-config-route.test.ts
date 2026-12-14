import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// #2055 T17: a source check. The /api/push/config route answers the key
// derived from the private key (pushPublicKey), and the web layer no longer
// declares or reads the VAPID_PUBLIC_KEY record.

const web = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "web", "src");
const code = (relative: string): string =>
  readFileSync(join(web, relative), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("the push config route (#2055 T17)", () => {
  it("does not read VAPID_PUBLIC_KEY from the environment, and answers pushPublicKey()", () => {
    const route = code("routes/api/push/config/+server.js");
    expect(route).not.toContain("VAPID_PUBLIC_KEY");
    expect(route).toContain("pushPublicKey");
  });

  it("web/src/env.js does not declare VAPID_PUBLIC_KEY", () => {
    expect(code("env.js")).not.toContain("VAPID_PUBLIC_KEY");
  });
});
