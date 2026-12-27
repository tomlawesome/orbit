import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// #2055 T17: a source check. The /api/push/config route answers the key
// derived from the private key (pushPublicKey), and the web layer no longer
// declares or reads the VAPID_PUBLIC_KEY record.

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, "..", "..", "web", "src");
const code = (relative: string, base: string = web): string =>
  readFileSync(join(base, relative), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("the push config route (#2055 T17)", () => {
  it("does not read VAPID_PUBLIC_KEY from the environment, and answers pushPublicKey()", () => {
    const route = code("http/routes/push/config.ts", here);
    expect(route).not.toContain("VAPID_PUBLIC_KEY");
    expect(route).toContain("pushPublicKey");
  });

  it("web/src/env.js does not declare VAPID_PUBLIC_KEY", () => {
    expect(code("env.js")).not.toContain("VAPID_PUBLIC_KEY");
  });
});
