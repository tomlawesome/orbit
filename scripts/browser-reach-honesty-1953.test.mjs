import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// A namespace import: a missing export fails the tests that read it, not the file.
import * as classifier from "./classify-changed-paths.mjs";

/*
 * #1953: the three tests that keep the browser-unreachable map honest against
 * the real tree (design ruling, "How the map is kept honest"). A failure here
 * is fixed by moving a mention into a comment or by shrinking a class, never by
 * loosening these tests.
 * Run: npx vitest run scripts/browser-reach-honesty-1953.test.mjs
 */

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const TREE = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", "HEAD"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\0")
  .filter(Boolean);

const plain = (pattern) => new RegExp(pattern.source, pattern.flags.replaceAll("g", "").replaceAll("y", ""));
const classes = () => classifier.BROWSER_UNREACHABLE_CLASSES.map(({ name, pattern }) => ({ name, pattern: plain(pattern) }));

// --- .dockerignore, as Docker reads it (later lines win, ! re-includes) ---------

function dockerignoreRules() {
  return read(".dockerignore")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const negate = line.startsWith("!");
      const glob = (negate ? line.slice(1) : line).replace(/^\/+/u, "").replace(/\/+$/u, "");
      let source = "";
      for (let index = 0; index < glob.length; index += 1) {
        const char = glob[index];
        if (char === "*" && glob[index + 1] === "*") {
          source += glob[index + 2] === "/" ? "(?:.*/)?" : ".*";
          index += glob[index + 2] === "/" ? 2 : 1;
        } else if (char === "*") source += "[^/]*";
        else if (char === "?") source += "[^/]";
        else source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
      }
      // A pattern naming a directory excludes everything below it.
      return { negate, regex: new RegExp(`^${source}(?:/.*)?$`, "u") };
    });
}

function dockerignored(path, rules) {
  let ignored = false;
  for (const rule of rules) if (rule.regex.test(path)) ignored = !rule.negate;
  return ignored;
}

// --- the Dockerfile's runtime stage ----------------------------------------------

/** The build-context sources of every COPY in the last stage (no --from=). */
function runtimeCopySources() {
  const lines = read("Dockerfile").replace(/\\\r?\n/gu, " ").split("\n");
  const lastFrom = lines.reduce((at, line, index) => (/^\s*FROM\s/iu.test(line) ? index : at), -1);
  expect(lastFrom).toBeGreaterThan(-1);
  const sources = [];
  for (const line of lines.slice(lastFrom + 1)) {
    const match = /^\s*(?:COPY|ADD)\s+(.*)$/iu.exec(line);
    if (!match) continue;
    const args = match[1].trim().split(/\s+/u);
    if (args.some((arg) => /^--from=/u.test(arg))) continue;
    const operands = args.filter((arg) => !arg.startsWith("--"));
    sources.push(...operands.slice(0, -1).map((source) => source.replace(/^\.\//u, "").replace(/\/+$/u, "")));
  }
  return sources;
}

function coveredBy(path, source) {
  if (source === "." || source === "") return true;
  if (/[*?[]/u.test(source)) {
    const regex = new RegExp(`^${source.replace(/[.+^${}()|\\]/gu, "\\$&").replaceAll("*", "[^/]*").replaceAll("?", "[^/]")}(?:/.*)?$`, "u");
    return regex.test(path);
  }
  return path === source || path.startsWith(`${source}/`);
}

describe("honesty 1: every unreachable class against the image build", () => {
  it("finds each class excluded by .dockerignore or named by no runtime COPY", () => {
    const rules = dockerignoreRules();
    const sources = runtimeCopySources();
    // COPY lines from the runtime stage only: `COPY . .` lives in the builder
    // stages, which the reference scan below covers.
    expect(sources).not.toContain(".");
    expect(sources).toContain("docker-compose.yml");
    expect(dockerignored("docs/releasing.md", rules)).toBe(true);
    expect(dockerignored(".env-orbit.example", rules)).toBe(false);
    const failures = [];
    for (const { name, pattern } of classes()) {
      const members = TREE.filter((path) => pattern.test(path));
      if (members.every((path) => dockerignored(path, rules))) continue;
      const copied = members.filter((path) => !dockerignored(path, rules) && sources.some((source) => coveredBy(path, source)));
      if (copied.length > 0) failures.push(`${name}: the runtime stage copies ${copied.slice(0, 5).join(", ")}`);
    }
    expect(failures).toEqual([]);
  });

  it("would catch supply-chain/licence-policy.yml, the worked example of a class that must stay out", () => {
    // The checker above, pointed at the path the ruling kept out of the map.
    const sources = runtimeCopySources();
    expect(dockerignored("supply-chain/licence-policy.yml", dockerignoreRules())).toBe(false);
    expect(sources.some((source) => coveredBy("supply-chain/licence-policy.yml", source))).toBe(true);
    expect(classifier.browserUnreachable(["supply-chain/licence-policy.yml"]).reaching).toEqual(["supply-chain/licence-policy.yml"]);
  });
});

// --- the reference scan over what the browsers run --------------------------------

const CODE = /\.(?:[cm]?[jt]sx?|svelte|html|css|json|sh|ya?ml|sql)$/u;

/** Comments blanked out, line breaks kept so line numbers still match. */
function codeLines(path, text) {
  const blank = (match) => match.replace(/[^\n]/gu, " ");
  let code = text;
  if (/\.(?:sh|ya?ml)$/u.test(path)) {
    code = code
      .split("\n")
      .map((line) => line.replace(/(^|\s)#.*$/u, "$1"))
      .join("\n");
  } else if (!/\.json$/u.test(path)) {
    code = code.replace(/<!--[\s\S]*?-->/gu, blank).replace(/\/\*[\s\S]*?\*\//gu, blank);
    if (!/\.css$/u.test(path)) code = code.replace(/(^|[\s;,(){}[\]])\/\/.*$/gmu, "$1");
    if (/\.sql$/u.test(path)) code = code.replace(/(^|\s)--.*$/gmu, "$1");
  }
  return code.split("\n");
}

function scanSet() {
  const runtimeScripts = TREE.filter(
    (path) => /\.(?:sh|[cm]?js)$/u.test(path) && runtimeCopySources().some((source) => coveredBy(path, source)),
  );
  const composeFiles = ["docker-compose.yml", ...classifier.CI_COMPOSE_FILES];
  const files = TREE.filter(
    (path) =>
      /^web\/src\//u.test(path) ||
      /^web\/tests\//u.test(path) ||
      /^web\/[^/]+\.config\.[^/]+$/u.test(path) ||
      /^tests\/e2e\//u.test(path) ||
      (/^src\//u.test(path) && !/\.test\.[^/]+$/u.test(path)) ||
      /^drizzle\//u.test(path),
  );
  return [...new Set([...files, "scripts/test-frontend.sh", ...runtimeScripts, ...composeFiles])].filter((path) => CODE.test(path));
}

function referencePatterns() {
  const rootMarkdown = TREE.filter((path) => /^[^/]+\.md$/u.test(path)).map((path) => path.replaceAll(".", "\\."));
  expect(rootMarkdown).toContain("README\\.md");
  const lead = "(?:^|[^\\w/.-])(?:\\.{1,2}/)*";
  return [
    { name: "docs/", regex: new RegExp(`${lead}docs/`, "u") },
    { name: ".github/", regex: new RegExp(`${lead}\\.github/`, "u") },
    { name: ".agents/", regex: new RegExp(`${lead}\\.agents/`, "u") },
    { name: ".gitleaksignore", regex: /\.gitleaksignore\b/u },
    { name: "root *.md", regex: new RegExp(`${lead}(?:${rootMarkdown.join("|")})(?![\\w.-])`, "u") },
    {
      name: ".test. import",
      regex: /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'`][^"'`]*\.test(?:\.[\w]+)?["'`]/u,
    },
  ];
}

describe("honesty 2: no browser-run file refers to an unreachable class", () => {
  it("scans the files the ruling lists", () => {
    const files = scanSet();
    for (const path of ["scripts/test-frontend.sh", "docker-compose.yml", "compose/docker-compose.acceptance.yml", "scripts/container-entrypoint.sh"]) {
      expect(files).toContain(path);
    }
    expect(files.some((path) => path.startsWith("web/src/"))).toBe(true);
    expect(files.some((path) => path.startsWith("tests/e2e/"))).toBe(true);
    expect(files.some((path) => path.startsWith("drizzle/"))).toBe(true);
    expect(files.some((path) => /^src\/.*\.test\./u.test(path))).toBe(false);
  });

  it("finds no string reference to docs/, .github/, .agents/, .gitleaksignore, a root *.md or a .test. import on a code line", () => {
    const patterns = referencePatterns();
    // The scanner itself: a mention inside a comment does not count, a code line does.
    const comments = codeLines("x.ts", "// see docs/flakes.md\nconst a = 1; /* docs/x.md\n README.md */\nconst b = \"https://example.test/docs/\";\n");
    expect(comments.filter((line) => patterns.some(({ regex }) => regex.test(line)))).toEqual([]);
    const shell = codeLines("x.sh", "# docs/flakes.md\necho ok # docs/x.md\ncat docs/x.md\n");
    expect(shell.filter((line) => patterns.some(({ regex }) => regex.test(line)))).toEqual(["cat docs/x.md"]);
    const imports = ['import { a } from "./a.test.mjs";', 'const b = "user@example.test";'];
    expect(imports.filter((line) => patterns.some(({ regex }) => regex.test(line)))).toEqual([imports[0]]);

    const hits = [];
    for (const path of scanSet()) {
      codeLines(path, read(path)).forEach((line, index) => {
        for (const { name, regex } of patterns) {
          if (regex.test(line)) hits.push(`${path}:${index + 1}: ${name}: ${line.trim().slice(0, 140)}`);
        }
      });
    }
    expect(hits).toEqual([]);
  });
});

// --- the pinned list -----------------------------------------------------------

// This file's own copy of the twelve classes and what each matches. Adding a
// class, or widening one, is a change to this list too: visible and reviewed.
const PINNED = [
  ["docs/**", /^docs\/.+$/u],
  ["*.md (root only)", /^[^/]+\.md$/u],
  [".agents/reviews/**/*.md", /^\.agents\/reviews\/(?:[^/]+\/)*[^/]+\.md$/u],
  [".github/**", /^\.github\/.+$/u],
  [".gitleaksignore", /^\.gitleaksignore$/u],
  [".private-details-allow.toml", /^\.private-details-allow\.toml$/u],
  [".gitignore", /^\.gitignore$/u],
  [".gitattributes", /^\.gitattributes$/u],
  ["LICENSE", /^LICENSE$/u],
  ["renovate.json", /^renovate\.json$/u],
  ["scripts/*.test.mjs", /^scripts\/[^/]+\.test\.mjs$/u],
  ["src/**/*.test.*", /^src\/(?:[^/]+\/)*[^/]*\.test\.[^/]*$/u],
];
const dotSegment = (path) => path.split("/").some((segment) => segment === "." || segment === "..");
const pinnedUnreachable = (path) => !dotSegment(path) && PINNED.some(([, pattern]) => pattern.test(path));

describe("honesty 3: the class list is pinned", () => {
  it("exports exactly the pinned class names, in order", () => {
    expect(classes().map((entry) => entry.name)).toEqual(PINNED.map(([name]) => name));
  });

  it("matches, class by class, exactly the tracked paths the pinned copy matches", () => {
    const exported = classes();
    const mismatches = [];
    for (const path of TREE) {
      PINNED.forEach(([name, pattern], index) => {
        const mine = pattern.test(path);
        const theirs = exported[index]?.pattern.test(path);
        if (mine !== theirs) mismatches.push(`${name}: ${path} (pinned ${mine}, exported ${theirs})`);
      });
    }
    expect(mismatches.slice(0, 20)).toEqual([]);
  });

  it("puts every tracked path in the list the pinned copy says, docker-compose.yml reaching", () => {
    const result = classifier.browserUnreachable(TREE);
    expect(result.unreachable).toEqual(TREE.filter(pinnedUnreachable));
    expect(result.reaching).toEqual(TREE.filter((path) => !pinnedUnreachable(path)));
    expect(result.reaching).toContain("docker-compose.yml");
    expect(result.reaching).toContain("supply-chain/licence-policy.yml");
    expect(result.unreachable).toContain("docs/releasing.md");
  });
});
