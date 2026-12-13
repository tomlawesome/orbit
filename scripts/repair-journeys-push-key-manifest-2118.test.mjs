import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
 * #2118: the push-key-restart journey of scripts/test-repair-journeys.sh (it
 * needs Docker, so it is checked here from the source). Its update must use its
 * own manifest, written with ORBIT_TEST_MANIFEST_UPDATE_FROM set to the
 * ORBIT_CONFIG_APPLIED_VERSION installed in "$target/.env-orbit", not the
 * shared $release_manifest.
 */
const source = readFileSync(new URL("./test-repair-journeys.sh", import.meta.url), "utf8");
const start = source.indexOf("journey_push_key_restart() {");
const journey = start < 0 ? "" : source.slice(start, source.indexOf("\n}\n", start));

describe("push-key-restart journey manifest (#2118)", () => {
  it("finds the journey", () => {
    expect(journey.length).toBeGreaterThan(0);
  });

  it("reads ORBIT_CONFIG_APPLIED_VERSION from the installed .env-orbit", () => {
    expect(journey).toMatch(/ORBIT_CONFIG_APPLIED_VERSION/u);
    expect(journey).toMatch(/\$target\/\.env-orbit/u);
  });

  it("writes its own manifest with ORBIT_TEST_MANIFEST_UPDATE_FROM set before the update", () => {
    expect(journey).toMatch(/ORBIT_TEST_MANIFEST_UPDATE_FROM=\S+\s+bash "\$repo_root\/scripts\/ci\/write-test-manifest\.sh" "\$workdir\/push-key-manifest\.json"/u);
    expect(journey).toMatch(/\$repo_root:?\/?[^\n]*|127\.0\.0\.1:\$registry_port\/\$repository/u);
    expect(journey).toContain("$pushed_digest");
  });

  it("passes that manifest, not the shared one, to the update install", () => {
    const update = journey.slice(journey.indexOf("# Then the update"));
    expect(update).toMatch(/ORBIT_RELEASE_MANIFEST="\$workdir\/push-key-manifest\.json"/u);
    expect(update).not.toContain('ORBIT_RELEASE_MANIFEST="$release_manifest"');
  });

  it("writes the manifest after the restart and before running the update", () => {
    const write = journey.indexOf("push-key-manifest.json");
    const install = journey.indexOf('bash "$repo_root/scripts/install.sh"');
    expect(write).toBeGreaterThan(-1);
    expect(write).toBeLessThan(install);
  });
});
