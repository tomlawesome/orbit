import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// A namespace import: a missing export fails the tests that read it, not the file.
import * as classifier from "./classify-changed-paths.mjs";

/*
 * #1953: which changed paths cannot reach the browser gates (screens_chromium,
 * smoke), and the per-service rule for docker-compose.yml. Written from the
 * issue, its design ruling and the build note alone, before the build.
 * Run: npx vitest run scripts/classify-browser-reach-1953.test.mjs
 */

const reach = (paths, options) => classifier.browserUnreachable(paths, options);

function expectUnreachable(path) {
  const result = reach([path]);
  expect(result.unreachable, path).toContain(path);
  expect(result.reaching, path).not.toContain(path);
}

function expectReaching(path, options) {
  const result = reach([path], options);
  expect(result.reaching, path).toContain(path);
  expect(result.unreachable, path).not.toContain(path);
}

describe("browserUnreachable: the unreachable classes", () => {
  const cases = {
    "docs/**": ["docs/flakes.md", "docs/adr/0042-promotion.md", "docs/images/screen.png"],
    "*.md (root only)": ["README.md", "CHANGELOG.md", "AGENTS.md", "SECURITY.md"],
    ".agents/reviews/**/*.md": [".agents/reviews/batch-a-2026-11.md", ".agents/reviews/2026/11/batch-b.md"],
    ".github/**": [
      ".github/supply-chain-policy.json",
      ".github/workflows/publish-from-gitlab.yml",
      ".github/ISSUE_TEMPLATE/delivery.yml",
      ".github/pull_request_template.md",
    ],
    ".gitleaksignore": [".gitleaksignore"],
    ".private-details-allow.toml": [".private-details-allow.toml"],
    ".gitignore": [".gitignore"],
    ".gitattributes": [".gitattributes"],
    LICENSE: ["LICENSE"],
    "renovate.json": ["renovate.json"],
    "scripts/*.test.mjs": ["scripts/get-orbit.test.mjs", "scripts/release-readiness.test.mjs"],
    "src/**/*.test.*": ["src/lib/config-contract.test.ts", "src/server/documents/extraction.test.ts", "src/x.test.tsx"],
  };
  for (const [name, paths] of Object.entries(cases)) {
    it(`puts ${name} in unreachable`, () => {
      for (const path of paths) expectUnreachable(path);
    });
  }
});

describe("browserUnreachable: what reaches", () => {
  it("reaches for every path the ruling names as reaching by decision", () => {
    for (const path of [
      "supply-chain/licence-policy.yml",
      "supply-chain/coverage-floors.mjs",
      "web/src/lib/about/credits.js",
      "web/src/lib/door/README.md",
      "web/src/lib/x.test.js",
      "web/tests/rig/v19-keyboard-pocket.spec.js",
      "web/package.json",
      "tests/e2e/v19-document-extraction.spec.ts",
      "tests/e2e/x.test.ts",
      "tests/quarantine.txt",
      "scripts/test-frontend.sh",
      "scripts/check-quarantine.mjs",
      ".gitlab-ci.yml",
      "scripts/ci/job-inputs.mjs",
      "scripts/ci/handoff-job.test.mjs",
      "Dockerfile",
      ".dockerignore",
      "compose/docker-compose.acceptance.yml",
      "compose/docker-compose.ci-cap.yml",
      "docker-compose.mail.yml",
      "config/tika-config.json",
      "drizzle/0001_init.sql",
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "src/lib/config-contract.ts",
      "scripts/release-readiness.mjs",
    ]) {
      expectReaching(path);
    }
  });

  it("reaches for a path in no class (an unknown directory, a .md below the root, a near miss)", () => {
    for (const path of [
      "unknown-dir/notes.txt",
      "tmp/x.md",
      ".agents/reviews/notes.txt",
      ".agents/other/x.md",
      "LICENSE.txt",
      "scripts/nested/x.test.mjs",
      "src/lib/x.ts",
    ]) {
      expectReaching(path);
    }
  });

  it("matches case-sensitively", () => {
    for (const path of ["Docs/flakes.md", "DOCS/x.md", "README.MD", "license", ".GitHub/x.yml"]) expectReaching(path);
  });

  it("reaches for an empty path, an absolute path and a path with a . or .. segment", () => {
    for (const path of [
      "",
      "/docs/x.md",
      "/README.md",
      "./docs/x.md",
      "docs/./x.md",
      "docs/../Dockerfile",
      "docs/../web/src/app.js",
      ".agents/reviews/../../Dockerfile.md",
      ".github/../web/x.js",
      "..",
      ".",
    ]) {
      expectReaching(path);
    }
  });

  it("returns the empty-list marker for an empty list or a value that is not a list", () => {
    for (const value of [[], null, undefined, "docs/x.md", { 0: "docs/x.md", length: 1 }]) {
      expect(reach(value)).toEqual({ unreachable: [], reaching: ["(empty change list)"] });
    }
  });
});

describe("browserUnreachable: the whole list", () => {
  it("puts every path in exactly one list, in the order given", () => {
    const paths = ["docs/a.md", "web/x.js", "README.md", "Dockerfile", ".github/supply-chain-policy.json", "unknown/y"];
    expect(reach(paths)).toEqual({
      unreachable: ["docs/a.md", "README.md", ".github/supply-chain-policy.json"],
      reaching: ["web/x.js", "Dockerfile", "unknown/y"],
    });
  });

  it("classifies both sides of a rename (git diff --no-renames shows two paths)", () => {
    // web/old.js renamed to docs/old.js: the old path still reaches.
    expect(reach(["web/old.js", "docs/old.js"])).toEqual({ unreachable: ["docs/old.js"], reaching: ["web/old.js"] });
    // docs/a.md renamed to docs/b.md: both sides unreachable.
    expect(reach(["docs/a.md", "docs/b.md"])).toEqual({ unreachable: ["docs/a.md", "docs/b.md"], reaching: [] });
  });

  it("lets docker-compose.yml be unreachable only with a compose verdict whose reaches is exactly false", () => {
    expectReaching("docker-compose.yml");
    expectReaching("docker-compose.yml", {});
    expectReaching("docker-compose.yml", { compose: { reaches: true, reason: "service orbit-app is started by CI" } });
    expectReaching("docker-compose.yml", { compose: { reaches: "false", services: ["orbit-ollama"] } });
    expectReaching("docker-compose.yml", { compose: { reaches: 0, services: ["orbit-ollama"] } });
    expectReaching("docker-compose.yml", { compose: { services: ["orbit-ollama"] } });
    expectReaching("docker-compose.yml", { compose: null });
    const result = reach(["docker-compose.yml", "docs/x.md"], { compose: { reaches: false, services: ["orbit-ollama"] } });
    expect(result).toEqual({ unreachable: ["docker-compose.yml", "docs/x.md"], reaching: [] });
  });

  it("does not let a compose verdict move any other compose file", () => {
    const compose = { reaches: false, services: ["orbit-ollama"] };
    for (const path of ["docker-compose.mail.yml", "compose/docker-compose.acceptance.yml", "compose/docker-compose.local-only.yml"]) {
      expectReaching(path, { compose });
    }
  });
});

describe("the exported lists", () => {
  it("names the twelve unreachable classes in order, each with a regular expression", () => {
    const classes = classifier.BROWSER_UNREACHABLE_CLASSES;
    expect(Object.isFrozen(classes)).toBe(true);
    expect(classes.map((entry) => entry.name)).toEqual([
      "docs/**",
      "*.md (root only)",
      ".agents/reviews/**/*.md",
      ".github/**",
      ".gitleaksignore",
      ".private-details-allow.toml",
      ".gitignore",
      ".gitattributes",
      "LICENSE",
      "renovate.json",
      "scripts/*.test.mjs",
      "src/**/*.test.*",
    ]);
    for (const entry of classes) expect(entry.pattern, entry.name).toBeInstanceOf(RegExp);
    expect(classes.some((entry) => entry.pattern.test("docker-compose.yml"))).toBe(false);
  });

  it("pins the CI compose profiles and files", () => {
    expect(Object.isFrozen(classifier.CI_COMPOSE_PROFILES)).toBe(true);
    expect(classifier.CI_COMPOSE_PROFILES).toEqual(["processing"]);
    expect(Object.isFrozen(classifier.CI_COMPOSE_FILES)).toBe(true);
    expect(classifier.CI_COMPOSE_FILES).toEqual([
      "docker-compose.mail.yml",
      "compose/docker-compose.acceptance.yml",
      "compose/docker-compose.ci-cap.yml",
      "compose/docker-compose.local-only.yml",
    ]);
  });
});

// --- composeServiceChange -------------------------------------------------------

// A small compose file in docker-compose.yml's shape: top-level keys at column
// 0, services at two spaces, comments between services, shell `&&` and `*` in
// commands (which are not anchors or aliases).
const BASE = [
  "name: orbit",
  "",
  "services:",
  "  orbit-db:",
  "    image: postgres:18-alpine",
  "    volumes:",
  "      - orbit-db-data:/var/lib/postgresql",
  "  orbit-app:",
  '    image: "${ORBIT_IMAGE:?Set ORBIT_IMAGE}"',
  "    depends_on:",
  "      orbit-db:",
  "        condition: service_healthy",
  "  # Optional parser; the CI stacks start it.",
  "  orbit-tika:",
  "    image: apache/tika:4.2.0-2-full",
  '    profiles: ["processing"]',
  "",
  "  # Optional model server; no CI stack starts it.",
  "  orbit-ollama:",
  "    image: ollama/ollama:0.40.18",
  '    profiles: ["ai"]',
  "    environment:",
  '      OLLAMA_NO_CLOUD: "1"',
  "    volumes:",
  "      - orbit-ollama-data:/root/.ollama",
  "",
  "  orbit-ollama-model-pull:",
  "    image: ollama/ollama:0.40.18",
  "    profiles:",
  "      - ai-model-pull",
  '    entrypoint: ["/bin/sh", "-eu", "-c"]',
  "    command:",
  "      - |",
  "        /bin/ollama serve > /tmp/pull.log 2>&1 &",
  "        server_pid=$$!",
  "        ls /tmp/*.log && echo ready",
  "        /bin/ollama list",
  "",
  "networks:",
  "  orbit-document-processing:",
  "    internal: true",
  "",
  "volumes:",
  "  orbit-db-data:",
  "  orbit-ollama-data:",
  "",
].join("\n");

const OLLAMA_IMAGE = "    image: ollama/ollama:0.40.18\n    profiles: [\"ai\"]";
const OLLAMA_IMAGE_NEW = "    image: ollama/ollama:0.40.19\n    profiles: [\"ai\"]";
const repinOllama = (text) => {
  expect(text).toContain(OLLAMA_IMAGE);
  return text.replace(OLLAMA_IMAGE, OLLAMA_IMAGE_NEW);
};
const change = (oldText, newText, options) => classifier.composeServiceChange(oldText, newText, options);

function expectReaches(result, { wholeFile = false } = {}) {
  expect(result.reaches).toBe(true);
  expect(typeof result.reason).toBe("string");
  expect(result.reason.trim()).not.toBe("");
  if (wholeFile) expect(result.reason.startsWith("whole file:"), result.reason).toBe(true);
}

describe("composeServiceChange (fixture texts)", () => {
  it("finds nothing for identical texts", () => {
    expect(change(BASE, BASE)).toEqual({ reaches: false, services: [] });
  });

  it("does not reach for an Ollama image tag change, naming orbit-ollama", () => {
    expect(change(BASE, repinOllama(BASE))).toEqual({ reaches: false, services: ["orbit-ollama"] });
  });

  it("names both Ollama services, sorted, when both are re-pinned (list-form profiles too)", () => {
    const both = repinOllama(BASE).replace(
      "  orbit-ollama-model-pull:\n    image: ollama/ollama:0.40.18",
      "  orbit-ollama-model-pull:\n    image: ollama/ollama:0.40.19",
    );
    expect(both).not.toContain("0.40.18");
    expect(change(BASE, both)).toEqual({ reaches: false, services: ["orbit-ollama", "orbit-ollama-model-pull"] });
  });

  it("reaches for an orbit-app change", () => {
    const next = BASE.replace('    image: "${ORBIT_IMAGE:?Set ORBIT_IMAGE}"', '    image: "${ORBIT_IMAGE:?Set ORBIT_IMAGE}"\n    mem_limit: 2g');
    expect(next).not.toBe(BASE);
    expectReaches(change(BASE, next));
  });

  it("reaches for a change to a service a CI profile starts", () => {
    const next = BASE.replace("apache/tika:4.2.0-2-full", "apache/tika:4.2.1-full");
    expectReaches(change(BASE, next));
  });

  it("reaches for a top-level volumes change", () => {
    const next = BASE.replace("  orbit-ollama-data:\n", "  orbit-ollama-data:\n  orbit-extra-data:\n");
    expect(next).not.toBe(BASE);
    expectReaches(change(BASE, next));
    // Even beside an otherwise unreachable Ollama change.
    expectReaches(change(BASE, repinOllama(next)));
  });

  it("reaches for a change to the top-level name or networks", () => {
    expectReaches(change(BASE, BASE.replace("name: orbit", "name: orbit-two")));
    expectReaches(change(BASE, BASE.replace("    internal: true", "    internal: false")));
  });

  it("reaches as a whole file for an anchor or alias where a value starts, anywhere", () => {
    const anchored = repinOllama(BASE).replace("    environment:\n      OLLAMA_NO_CLOUD", "    environment: &ollama-env\n      OLLAMA_NO_CLOUD");
    expect(anchored).toContain("&ollama-env");
    expectReaches(change(BASE, anchored), { wholeFile: true });
    const aliased = anchored.replace(
      "  orbit-ollama-model-pull:\n    image: ollama/ollama:0.40.18",
      "  orbit-ollama-model-pull:\n    image: ollama/ollama:0.40.18\n    environment: *ollama-env",
    );
    expectReaches(change(BASE, aliased), { wholeFile: true });
    // An anchor on the old side only counts too.
    expectReaches(change(anchored, BASE), { wholeFile: true });
  });

  it("reaches as a whole file for an anchor on a list item's key after a block text in that item", () => {
    // `- K: |` starts a block text; the sibling key two columns in from the
    // dash ends it. The anchor on that sibling must still be seen.
    const before = [
      "name: orbit",
      "",
      "services:",
      "  orbit-app:",
      '    image: "${ORBIT_IMAGE:?Set ORBIT_IMAGE}"',
      "    configs:",
      "      - K: |",
      "          a line of text",
      "        V: *a",
      "  orbit-ollama:",
      "    image: ollama/ollama:0.40.18",
      '    profiles: ["ai"]',
      "    configs:",
      "      - K: |",
      "          a line of text",
      "        W: &a one",
      "",
    ].join("\n");
    const after = before.replace("        W: &a one", "        W: &a two");
    expect(after).not.toBe(before);
    expectReaches(change(before, after), { wholeFile: true });
  });

  it("reaches as a whole file for a merge key", () => {
    const merged = repinOllama(BASE).replace("    environment:\n      OLLAMA_NO_CLOUD", "    environment:\n      <<: {}\n      OLLAMA_NO_CLOUD");
    expect(merged).toContain("<<:");
    expectReaches(change(BASE, merged), { wholeFile: true });
  });

  it("reaches as a whole file for an extends: or include: key", () => {
    const extended = repinOllama(BASE).replace('    profiles: ["ai"]', '    profiles: ["ai"]\n    extends:\n      service: orbit-tika');
    expectReaches(change(BASE, extended), { wholeFile: true });
    const included = `include:\n  - compose/extra.yml\n${repinOllama(BASE)}`;
    expectReaches(change(`include:\n  - compose/extra.yml\n${BASE}`, included), { wholeFile: true });
  });

  it("reaches when profiles: is removed from orbit-ollama", () => {
    const next = BASE.replace('    image: ollama/ollama:0.40.18\n    profiles: ["ai"]\n', "    image: ollama/ollama:0.40.18\n");
    expect(next).not.toBe(BASE);
    expectReaches(change(BASE, next));
  });

  it("reaches when orbit-app gains depends_on: [orbit-ollama]", () => {
    const next = BASE.replace("      orbit-db:\n        condition: service_healthy", "      orbit-db:\n        condition: service_healthy\n      orbit-ollama:\n        condition: service_started");
    expect(next).not.toBe(BASE);
    expectReaches(change(BASE, repinOllama(next)));
  });

  it("reaches for an Ollama change when an unchanged service names it under depends_on, in list form", () => {
    const withList = BASE.replace(
      "    depends_on:\n      orbit-db:\n        condition: service_healthy",
      "    depends_on:\n      - orbit-db\n      - orbit-ollama",
    );
    expect(withList).not.toBe(BASE);
    expectReaches(change(withList, repinOllama(withList)));
  });

  it("reaches for an Ollama change when an unchanged service names it under depends_on, in map form", () => {
    const withMap = BASE.replace(
      "      orbit-db:\n        condition: service_healthy",
      "      orbit-db:\n        condition: service_healthy\n      orbit-ollama:\n        condition: service_started",
    );
    expect(withMap).not.toBe(BASE);
    expectReaches(change(withMap, repinOllama(withMap)));
  });

  it("reaches for an Ollama change when another profiled service depends on it", () => {
    const withPull = BASE.replace("      - ai-model-pull\n", "      - ai-model-pull\n    depends_on:\n      - orbit-ollama\n");
    expect(withPull).not.toBe(BASE);
    expectReaches(change(withPull, repinOllama(withPull)));
  });

  it("does not reach for a new service whose profiles are all outside the CI set", () => {
    const next = BASE.replace(
      "\nnetworks:\n",
      '\n  orbit-ai-extra:\n    image: example/extra:1.0\n    profiles: ["ai", "ai-extra"]\n\nnetworks:\n',
    );
    expect(next).not.toBe(BASE);
    expect(change(BASE, next)).toEqual({ reaches: false, services: ["orbit-ai-extra"] });
  });

  it("does not reach for a removed service that carried a non-CI profile", () => {
    // Without the comment above it, so no neighbour's lines can move.
    const plain = BASE.replace("  # Optional model server; no CI stack starts it.\n", "");
    const next = plain.replace(
      '  orbit-ollama:\n    image: ollama/ollama:0.40.18\n    profiles: ["ai"]\n    environment:\n      OLLAMA_NO_CLOUD: "1"\n    volumes:\n      - orbit-ollama-data:/root/.ollama\n\n',
      "",
    );
    expect(next).not.toContain("  orbit-ollama:\n");
    expect(change(plain, next)).toEqual({ reaches: false, services: ["orbit-ollama"] });
  });

  it("reaches for a new service in the CI profile, or with no profiles", () => {
    const inCi = BASE.replace("\nnetworks:\n", '\n  orbit-extra:\n    image: example/extra:1.0\n    profiles: ["processing"]\n\nnetworks:\n');
    expectReaches(change(BASE, inCi));
    const mixed = BASE.replace("\nnetworks:\n", '\n  orbit-extra:\n    image: example/extra:1.0\n    profiles: ["ai", "processing"]\n\nnetworks:\n');
    expectReaches(change(BASE, mixed));
    const none = BASE.replace("\nnetworks:\n", "\n  orbit-extra:\n    image: example/extra:1.0\n\nnetworks:\n");
    expectReaches(change(BASE, none));
  });

  it("reaches for a profiles: form that is neither a one-line list nor a list below the key", () => {
    const scalar = repinOllama(BASE).replace('    profiles: ["ai"]', "    profiles: ai");
    expectReaches(change(BASE.replace('    profiles: ["ai"]', "    profiles: ai"), scalar));
  });

  it("reaches as a whole file for tab indentation", () => {
    const tabbed = repinOllama(BASE).replace("    image: ollama/ollama:0.40.19", "\timage: ollama/ollama:0.40.19");
    expect(tabbed).toContain("\timage");
    expectReaches(change(BASE, tabbed), { wholeFile: true });
  });

  it("reaches when there is no services: block", () => {
    const noServices = "name: orbit\n\nvolumes:\n  orbit-ollama-data:\n";
    expectReaches(change(noServices, `${noServices}  orbit-extra-data:\n`));
    expectReaches(change(BASE, BASE.replace("services:", "servicez:")));
  });

  it("reaches as a whole file for a top-level key it does not expect, even beside an Ollama-only change", () => {
    const odd = BASE.replace("\nnetworks:\n", "\nx-ollama-defaults:\n  restart: unless-stopped\n\nnetworks:\n");
    expect(odd).toContain("x-ollama-defaults");
    expectReaches(change(odd, repinOllama(odd)), { wholeFile: true });
  });

  it("reaches when a CI compose file names the changed service", () => {
    const overlay = "services:\n  orbit-ollama:\n    mem_limit: 1g\n";
    expectReaches(change(BASE, repinOllama(BASE), { otherComposeTexts: [overlay] }));
    expectReaches(change(BASE, repinOllama(BASE), { otherComposeTexts: ["services: {}\n", `# uses orbit-ollama\n${overlay}`] }));
  });

  it("still does not reach when the CI compose files name only other services", () => {
    const overlay = "services:\n  orbit-app:\n    cpus: \"0.6\"\n  orbit-db:\n    cpus: \"0.4\"\n";
    expect(change(BASE, repinOllama(BASE), { otherComposeTexts: [overlay, overlay] })).toEqual({
      reaches: false,
      services: ["orbit-ollama"],
    });
  });

  it("reaches when the file is new or gone on one side", () => {
    expectReaches(change(undefined, BASE));
    expectReaches(change(BASE, null));
    expectReaches(change(null, null));
  });
});

describe("composeServiceChange (the real docker-compose.yml)", () => {
  it("does not reach when only the orbit-ollama image line changes, despite && and * in its shell commands", () => {
    const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    const text = read("docker-compose.yml");
    const start = text.indexOf("\n  orbit-ollama:\n");
    expect(start).toBeGreaterThan(-1);
    const imageAt = text.indexOf("\n    image: ", start);
    const lineEnd = text.indexOf("\n", imageAt + 1);
    const repinned = `${text.slice(0, imageAt)}\n    image: ollama/ollama:9.9.9@sha256:${"0".repeat(64)}${text.slice(lineEnd)}`;
    expect(repinned).not.toBe(text);
    const overlays = classifier.CI_COMPOSE_FILES.map(read);
    expect(classifier.composeServiceChange(text, repinned, { otherComposeTexts: [...overlays, ...overlays] })).toEqual({
      reaches: false,
      services: ["orbit-ollama"],
    });
  });
});

// --- the CI profile set, kept honest against what the jobs start ------------------

describe("CI_COMPOSE_PROFILES against scripts/ci, scripts/test-frontend.sh and .gitlab-ci.yml", () => {
  it("equals the union of the profiles the CI jobs start stacks with", async () => {
    const { execFileSync } = await import("node:child_process");
    const { fileURLToPath } = await import("node:url");
    const root = new URL("../", import.meta.url);
    // chunk-inputs: scripts/ci/*.sh scripts/test-frontend.sh .gitlab-ci.yml
    const files = execFileSync("git", ["ls-files", "--", "scripts/ci/*.sh", "scripts/test-frontend.sh", ".gitlab-ci.yml"], {
      cwd: fileURLToPath(root),
      encoding: "utf8",
    })
      .split("\n")
      .filter((path) => path === ".gitlab-ci.yml" || path === "scripts/test-frontend.sh" || /^scripts\/ci\/[^/]+\.sh$/u.test(path));
    expect(files).toContain(".gitlab-ci.yml");
    expect(files).toContain("scripts/ci/create-test-configuration.sh");

    const profiles = new Set();
    const configOnly = [];
    for (const path of files) {
      // Comment lines out, continuation lines joined into one logical line.
      const lines = readFileSync(new URL(path, root), "utf8")
        .split("\n")
        .filter((line) => !/^\s*#/u.test(line))
        .join("\n")
        .replace(/\\\n/gu, " ")
        .split("\n");
      const composeLines = lines.filter((line) => /\bdocker compose\b/u.test(line));
      // A script whose every compose call is `config` (or `version`) only
      // resolves files and starts nothing (scripts/ci/validate-compose.sh), so
      // the profiles it names are not ones a CI stack runs with.
      const resolvesOnly =
        composeLines.length > 0 && composeLines.every((line) => /\bdocker compose\b.*\b(?:config|version)\b/u.test(line));
      if (resolvesOnly) {
        configOnly.push(path);
        continue;
      }
      for (const line of lines) {
        for (const match of line.matchAll(/--profile[ =]+["']?([A-Za-z0-9_.-]+)/gu)) profiles.add(match[1]);
        for (const match of line.matchAll(/\bCOMPOSE_PROFILES\s*[=:]\s*["']?([A-Za-z0-9_.,-]*)/gu)) {
          for (const name of match[1].split(",")) if (name) profiles.add(name);
        }
      }
    }
    expect(configOnly).toContain("scripts/ci/validate-compose.sh");
    expect([...profiles].sort()).toEqual([...classifier.CI_COMPOSE_PROFILES].sort());
  });
});
