import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import {
  BATCH_EVENTS,
  OTHER_EVENTS,
  evaluate,
  pipelineOf,
  workflowOf,
} from "../test-support/ci-simulate.mjs";
import {
  effectiveRules,
  jobBlock,
  readCi,
} from "../test-support/gitlab-ci.mjs";

/*
 * No unpinned tool in the docker and integration chunks (#2128, note 90116
 * item 5; the gate 1 ruling: bake the tools into the digest-pinned test
 * image). Written from the specification alone, before the code exists.
 *
 *  1. ci/test-image/Dockerfile has two named targets: `test` (the pinned Node
 *     image with jq, poppler-utils, fonts-liberation) and `test-docker`
 *     (`test` plus the docker client and the Compose plugin).
 *  2. Every outside image the Dockerfile names (FROM, COPY --from) is pinned
 *     by digest; the Node image equals $NODE_IMAGE, the Docker image equals
 *     the docker chunks' dind service.
 *  3. `test_image` builds and pushes both targets, each under its own tag
 *     naming the Dockerfile's content, and writes `<target> <digest>` lines.
 *  4. `test_image` also runs on a merge request into a batch branch when the
 *     Dockerfile changed; its other rules stay.
 *  5. CHUNK_TEST_IMAGE_BUILT "true": no run-time install, a missing tool fails
 *     the job naming it. "false": the run-time installs stay.
 *  6. The switch and the images agree.
 *
 * Nothing here needs a Docker daemon or the network. The shell in the YAML is
 * run, with stub programs first on PATH; it is not pattern-matched.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../..");
const read = (relative) =>
  readFileSync(join(ROOT, relative), "utf8").replaceAll("\r\n", "\n");

const TEMPLATE = "scripts/ci/chunks-jobs.template.yml";
const GENERATED = "ci/chunks-jobs.yml";
const DOCKERFILE = "ci/test-image/Dockerfile";
const FILES = [TEMPLATE, GENERATED];

const scratch = [];
const temp = (prefix) => {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(directory);
  return directory;
};
afterAll(() => {
  for (const directory of scratch)
    rmSync(directory, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Reading the YAML (the repository has no YAML library in scope).
// ---------------------------------------------------------------------------

// The lines of a top-level key's block, header excluded.
function topBlock(text, name) {
  const lines = text.split("\n");
  const at = lines.findIndex((line) => line === `${name}:`);
  if (at === -1) throw new Error(`no ${name} in the text`);
  const body = [];
  for (const line of lines.slice(at + 1)) {
    if (/^\S/u.test(line)) break;
    body.push(line);
  }
  return body;
}

// The body of `  key: &anchor |` at indent 2, dedented.
function anchorBody(text, anchor) {
  const lines = text.split("\n");
  const at = lines.findIndex((line) =>
    new RegExp(`^ {2}[\\w-]+: &${anchor} \\|\\s*$`, "u").test(line),
  );
  if (at === -1) throw new Error(`no block anchor &${anchor}`);
  const body = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() !== "" && !line.startsWith("    ")) break;
    body.push(line.slice(4));
  }
  while (body.length > 0 && body.at(-1).trim() === "") body.pop();
  return body.join("\n");
}

// The items of a list whose dashes sit at `indent`: `- |` blocks as their
// text, `- *alias` through `resolve`, a plain `- cmd` as itself.
function listItems(lines, indent, resolve) {
  const pad = " ".repeat(indent);
  const items = [];
  let block = null;
  const close = () => {
    if (block) {
      while (block.length > 0 && block.at(-1).trim() === "") block.pop();
      items.push(block.join("\n"));
      block = null;
    }
  };
  for (const line of lines) {
    if (line.startsWith(`${pad}- `)) {
      close();
      const rest = line.slice(indent + 2);
      if (rest.trim() === "|") block = [];
      else if (rest.startsWith("*")) items.push(resolve(rest.slice(1).trim()));
      else items.push(rest);
    } else if (block && (line.trim() === "" || line.startsWith(`${pad}  `))) {
      block.push(line.trim() === "" ? "" : line.slice(indent + 2));
    } else if (/^ *#/u.test(line) || line.trim() === "") {
      if (block && line.trim() === "") block.push("");
      else close();
    } else {
      close();
      if (new RegExp(`^ {0,${indent - 1}}\\S`, "u").test(line)) break;
    }
  }
  close();
  return items;
}

// The before_script a chunk of this kind runs: its own kind's, else `.orbit_chunk`'s.
function beforeScript(text, kind) {
  for (const name of kind === "docker"
    ? [".chunk_docker", ".orbit_chunk"]
    : [".orbit_chunk"]) {
    const body = topBlock(text, name);
    const at = body.findIndex((line) => /^ {2}before_script:\s*$/u.test(line));
    if (at === -1) continue;
    return listItems(body.slice(at + 1), 4, (alias) => anchorBody(text, alias));
  }
  throw new Error(`no before_script for ${kind}`);
}

// The shell the job's setup runs, less the lane gate and the reuse gate (they
// need the repository's other scripts and have nothing to do with tools).
const FONTS_PATH = "/usr/share/fonts/truetype/liberation";
const toolSetupItems = (text, kind) =>
  beforeScript(text, kind).filter(
    (item) =>
      !item.includes("reuse-gate.sh") &&
      !item.includes("$CHUNK_KIND") &&
      !item.startsWith("!reference") &&
      !item.includes("reuse-evidence.sh"),
  );

// ---------------------------------------------------------------------------
// Point 5: the shell, run against stub commands.
// ---------------------------------------------------------------------------

const BASE_TOOLS = [
  "env",
  "seq",
  "sleep",
  "install",
  "chmod",
  "cat",
  "mkdir",
  "tr",
  "grep",
  "sed",
  "dirname",
  "head",
  "tee",
  "rm",
  "ls",
  "touch",
  "uname",
  "sort",
  "cut",
  "basename",
  "cp",
  "mv",
  "id",
  "date",
  "wc",
  "awk",
  "sha256sum",
  "printf",
  "test",
  "true",
  "false",
  "echo",
];
const systemTool = (name) => {
  const found = spawnSync("/bin/sh", ["-c", `command -v ${name}`], {
    encoding: "utf8",
  });
  const path = found.stdout.trim();
  return found.status === 0 && path.startsWith("/") ? path : null;
};
const BASE_PATHS = Object.fromEntries(
  BASE_TOOLS.map((name) => [name, systemTool(name)]).filter(([, path]) => path),
);

const executable = (path, body) => {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
};

// Installers never really run. Each logs `name args`. apt-get also "installs":
// a package it is asked for puts its tool where the job will find it, so a
// run that is allowed to install ends as a job on a good image would.
const LOGGER = (name) =>
  `#!/bin/sh\nprintf '%s\\n' "${name} $*" >> "$STUB_CALLS"\nexit 0\n`;
const APT_GET = `#!/bin/sh
printf '%s\\n' "apt-get $*" >> "$STUB_CALLS"
for arg in "$@"; do
  case "$arg" in
    jq) cp "$STUB_TOOL" "$STUB_BIN/jq" ;;
    poppler-utils) cp "$STUB_TOOL" "$STUB_BIN/pdftoppm" ;;
    fonts-liberation) mkdir -p "$STUB_FONTS" ;;
    docker-ce-cli) cp "$STUB_DOCKER" "$STUB_BIN/docker" ;;
  esac
done
exit 0
`;
const CURL = `#!/bin/sh
printf '%s\\n' "curl $*" >> "$STUB_CALLS"
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then : > "$2"; fi
  shift
done
exit 0
`;
const PRESENT_TOOL = "#!/bin/sh\nexit 0\n";
const DOCKER = `#!/bin/sh
case "$1" in
  compose) [ -n "$STUB_NO_COMPOSE" ] && exit 1 ;;
esac
exit 0
`;
const INSTALLERS = ["apt-get", "apt", "curl", "wget", "pip", "pip3", "dpkg"];

function sandbox() {
  const directory = temp("orbit-test-image-");
  const bin = join(directory, "bin");
  mkdirSync(bin);
  for (const [name, path] of Object.entries(BASE_PATHS))
    symlinkSync(path, join(bin, name));
  for (const name of ["corepack", "pnpm"])
    executable(join(bin, name), "#!/bin/sh\nexit 0\n");
  executable(join(bin, "node"), "#!/bin/sh\necho pnpm@9.0.0\n");
  for (const name of INSTALLERS) executable(join(bin, name), LOGGER(name));
  executable(join(bin, "apt-get"), APT_GET);
  executable(join(bin, "curl"), CURL);
  executable(join(directory, "tool-stub"), PRESENT_TOOL);
  executable(join(directory, "docker-stub"), DOCKER);
  return {
    directory,
    bin,
    fonts: join(directory, "fonts"),
    etcApt: join(directory, "etc-apt"),
    calls: join(directory, "calls.log"),
  };
}

// Runs the setup of one kind of chunk. `present` names the tools already in
// the image; `switch` is CHUNK_TEST_IMAGE_BUILT.
function runSetup({
  file = GENERATED,
  kind,
  built,
  present = [],
  noCompose = false,
}) {
  const box = sandbox();
  const text = read(file);
  const items = toolSetupItems(text, kind);
  let script = items.join("\n");
  expect(script, "the setup checks the fonts directory").toContain(FONTS_PATH);
  script = script
    .replaceAll(FONTS_PATH, box.fonts)
    .replaceAll("/etc/apt", box.etcApt);
  const tools = new Set(present);
  if (tools.has("jq")) executable(join(box.bin, "jq"), PRESENT_TOOL);
  if (tools.has("pdftoppm"))
    executable(join(box.bin, "pdftoppm"), PRESENT_TOOL);
  if (tools.has("docker")) executable(join(box.bin, "docker"), DOCKER);
  if (tools.has("fonts")) mkdirSync(box.fonts);
  if (!built)
    mkdirSync(join(box.etcApt, "sources.list.d"), { recursive: true });
  writeFileSync(box.calls, "");
  const result = spawnSync("/bin/sh", ["-c", script], {
    cwd: box.directory,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: box.bin,
      HOME: box.directory,
      CHUNK_TEST_IMAGE_BUILT: built ? "true" : "false",
      CHUNK_KIND: kind,
      CI_PROJECT_DIR: box.directory,
      DOCKER_HOST: "tcp://docker:2375",
      STUB_CALLS: box.calls,
      STUB_BIN: box.bin,
      STUB_FONTS: box.fonts,
      STUB_TOOL: join(box.directory, "tool-stub"),
      STUB_DOCKER: join(box.directory, "docker-stub"),
      ...(noCompose ? { STUB_NO_COMPOSE: "1" } : {}),
    },
  });
  expect(result.error, String(result.error)).toBeUndefined();
  const calls = readFileSync(box.calls, "utf8").split("\n").filter(Boolean);
  return {
    status: result.status,
    output: `${result.stdout}\n${result.stderr}`,
    calls,
    installerCalls: calls.filter((call) =>
      INSTALLERS.includes(call.split(" ")[0]),
    ),
    touchedApt: existsSync(box.etcApt),
  };
}

const KINDS = ["node", "integration", "docker"];
const IMAGE_TOOLS = ["jq", "pdftoppm", "fonts"];
const MISSING = {
  jq: { absent: "jq", names: /\bjq\b/u },
  pdftoppm: { absent: "pdftoppm", names: /pdftoppm/u },
  fonts: { absent: "fonts", names: /fonts-liberation|liberation/iu },
  docker: { absent: "docker", names: /\bdocker\b/u, dockerOnly: true },
  compose: { absent: "compose", names: /compose/iu, dockerOnly: true },
};
const everything = (kind) => [
  ...IMAGE_TOOLS,
  ...(kind === "docker" ? ["docker"] : []),
];

describe.each(FILES)('CHUNK_TEST_IMAGE_BUILT "true" (%s)', (file) => {
  describe.each(KINDS)("a %s chunk", (kind) => {
    it("runs its setup with every tool present, installs nothing and adds no apt source", () => {
      const result = runSetup({
        file,
        kind,
        built: true,
        present: everything(kind),
      });
      expect(result.output).not.toMatch(/not found/u);
      expect(result.installerCalls).toEqual([]);
      expect(result.touchedApt).toBe(false);
      expect(result.status).toBe(0);
    });

    for (const [tool, { names, dockerOnly }] of Object.entries(MISSING)) {
      if (dockerOnly && kind !== "docker") continue;
      it(`fails naming ${tool} when it is missing, and installs nothing`, () => {
        const present = everything(kind).filter((name) => name !== tool);
        const result = runSetup({
          file,
          kind,
          built: true,
          present,
          noCompose: tool === "compose",
        });
        expect(result.installerCalls, "no apt-get, curl or pip call").toEqual(
          [],
        );
        expect(result.touchedApt, "no apt source is added").toBe(false);
        expect(result.status, result.output).not.toBe(0);
        expect(result.output).toMatch(names);
        // The job's own message, not the shell's "docker: not found".
        expect(result.output).toContain("rebuild ci/test-image/Dockerfile");
        expect(result.output).toMatch(/the chunk image lacks/u);
      });
    }
  });

  it("does not ask a node or integration chunk for a Docker client", () => {
    for (const kind of ["node", "integration"]) {
      const result = runSetup({
        file,
        kind,
        built: true,
        present: IMAGE_TOOLS,
      });
      expect(result.status, result.output).toBe(0);
      expect(result.output).not.toMatch(/docker/iu);
    }
  });
});

describe.each(FILES)('CHUNK_TEST_IMAGE_BUILT "false" (%s)', (file) => {
  describe.each(KINDS)("a %s chunk", (kind) => {
    it("still installs jq, poppler-utils and fonts-liberation at run time", () => {
      const result = runSetup({ file, kind, built: false });
      const apt = result.calls
        .filter((call) => call.startsWith("apt-get "))
        .join("\n");
      expect(apt).toMatch(/\bjq\b/u);
      expect(apt).toMatch(/poppler-utils/u);
      expect(apt).toMatch(/fonts-liberation/u);
      expect(result.status, result.output).toBe(0);
    });
  });

  it("still installs the Docker client and Compose plugin for a docker chunk", () => {
    const result = runSetup({ file, kind: "docker", built: false });
    const apt = result.calls
      .filter((call) => call.startsWith("apt-get "))
      .join("\n");
    expect(apt).toMatch(/docker-ce-cli/u);
    expect(apt).toMatch(/docker-compose-plugin/u);
    expect(result.calls.some((call) => call.startsWith("curl "))).toBe(true);
    expect(result.status, result.output).toBe(0);
  });

  it("gives a node or integration chunk no Docker client", () => {
    for (const kind of ["node", "integration"]) {
      const result = runSetup({ file, kind, built: false });
      expect(result.calls.join("\n")).not.toMatch(/docker/iu);
    }
  });
});

// ---------------------------------------------------------------------------
// Point 6: the switch and the images agree.
// ---------------------------------------------------------------------------

const TEST_IMAGE = `registry.example.test/ai/orbit/test-image@sha256:${"a".repeat(64)}`;
const TEST_DOCKER_IMAGE = `registry.example.test/ai/orbit/test-image-docker@sha256:${"b".repeat(64)}`;
const NODE_IMAGE_REF = /^ {2}NODE_IMAGE: (\S+)$/mu.exec(
  read(".gitlab-ci.yml"),
)?.[1];

const isTestImage = (name) =>
  /(?:\$\{?CI_REGISTRY_IMAGE\}?|\/ai\/orbit)\/test-image[^@\s]*@sha256:[0-9a-f]{64}$/u.test(
    name ?? "",
  );

// The `name:` of a hidden job's image, or null when the job names none.
function imageName(text, hidden) {
  const body = topBlock(text, hidden);
  const at = body.findIndex((line) => /^ {2}image:/u.test(line));
  if (at === -1) return null;
  const inline = /^ {2}image:\s*(\S.*)$/u.exec(body[at]);
  if (inline) return inline[1].trim();
  for (const line of body.slice(at + 1)) {
    if (/^ {2}\S/u.test(line)) break;
    const name = /^ {4}name:\s*(\S+)/u.exec(line);
    if (name) return name[1];
  }
  return null;
}

const switchOf = (text) =>
  /^ {2}CHUNK_TEST_IMAGE_BUILT: "(true|false)"/mu.exec(text)?.[1];

// What is wrong with the pairing of the switch and the two images; [] when
// they agree. "true": both `.orbit_chunk` and `.chunk_docker` name this project's
// test-image by digest, and not the same image (they are different targets).
// "false": neither does.
function switchProblems(text) {
  const value = switchOf(text);
  const plain = imageName(text, ".orbit_chunk");
  const docker = imageName(text, ".chunk_docker");
  const problems = [];
  if (value !== "true" && value !== "false")
    return [`the switch is ${JSON.stringify(value)}`];
  if (value === "true") {
    if (!isTestImage(plain))
      problems.push(`the switch is "true" but .orbit_chunk names ${plain}`);
    if (!isTestImage(docker))
      problems.push(`the switch is "true" but .chunk_docker names ${docker}`);
    if (isTestImage(plain) && plain === docker)
      problems.push("the two targets share one image");
  } else {
    if (isTestImage(plain))
      problems.push(`the switch is "false" but .orbit_chunk names ${plain}`);
    if (isTestImage(docker))
      problems.push(`the switch is "false" but .chunk_docker names ${docker}`);
  }
  return problems;
}

const withSwitch = (text, value) =>
  text.replace(
    /^( {2}CHUNK_TEST_IMAGE_BUILT: )"(?:true|false)"/mu,
    `$1"${value}"`,
  );
function withImage(text, hidden, name) {
  const lines = text.split("\n");
  const head = lines.findIndex((line) => line === `${hidden}:`);
  let end = lines.findIndex((line, index) => index > head && /^\S/u.test(line));
  if (end === -1) end = lines.length;
  const image = lines.findIndex(
    (line, index) => index > head && index < end && /^ {2}image:/u.test(line),
  );
  if (image === -1) {
    lines.splice(
      head + 1,
      0,
      "  image:",
      `    name: ${name}`,
      "    pull_policy: if-not-present",
    );
  } else if (/^ {2}image:\s*\S/u.test(lines[image])) {
    lines[image] = `  image: ${name}`;
  } else {
    const nameAt = lines.findIndex(
      (line, index) => index > image && index < end && /^ {4}name:/u.test(line),
    );
    lines[nameAt] = `    name: ${name}`;
  }
  return lines.join("\n");
}
const withImages = (text, plainName, dockerName) =>
  withImage(withImage(text, ".orbit_chunk", plainName), ".chunk_docker", dockerName);

describe.each(FILES)("the switch and the images (%s)", (file) => {
  const text = read(file);

  it("agree, whichever value the switch has today", () => {
    expect(switchProblems(text)).toEqual([]);
  });

  it('judges "true" with the plain image wrong', () => {
    const altered = withImages(
      withSwitch(text, "true"),
      NODE_IMAGE_REF,
      NODE_IMAGE_REF,
    );
    expect(switchProblems(altered)).not.toEqual([]);
  });

  it('judges "false" with the test image wrong', () => {
    const altered = withImages(
      withSwitch(text, "false"),
      TEST_IMAGE,
      TEST_DOCKER_IMAGE,
    );
    expect(switchProblems(altered)).not.toEqual([]);
  });

  it('judges "true" with the test image on only one of the two wrong', () => {
    const onlyNode = withImages(
      withSwitch(text, "true"),
      TEST_IMAGE,
      NODE_IMAGE_REF,
    );
    const onlyDocker = withImages(
      withSwitch(text, "true"),
      NODE_IMAGE_REF,
      TEST_DOCKER_IMAGE,
    );
    expect(switchProblems(onlyNode)).not.toEqual([]);
    expect(switchProblems(onlyDocker)).not.toEqual([]);
  });

  it('judges "true" with one image for both targets wrong', () => {
    expect(
      switchProblems(
        withImages(withSwitch(text, "true"), TEST_IMAGE, TEST_IMAGE),
      ),
    ).not.toEqual([]);
  });

  it("judges the two consistent pairings right", () => {
    expect(
      switchProblems(
        withImages(withSwitch(text, "true"), TEST_IMAGE, TEST_DOCKER_IMAGE),
      ),
    ).toEqual([]);
    expect(
      switchProblems(
        withImages(withSwitch(text, "false"), NODE_IMAGE_REF, NODE_IMAGE_REF),
      ),
    ).toEqual([]);
  });
});

it("holds the same switch value in the template and the generated file", () => {
  expect(switchOf(read(GENERATED))).toBe(switchOf(read(TEMPLATE)));
});

// ---------------------------------------------------------------------------
// Points 1 and 2: the Dockerfile.
// ---------------------------------------------------------------------------

// Stages with their instructions (continuations joined, comments dropped).
function parseDockerfile(source) {
  const instructions = [];
  let pending = "";
  for (const raw of source.split("\n")) {
    if (pending === "" && /^\s*(#|$)/u.test(raw)) continue;
    const line = pending + raw.trim();
    if (line.endsWith("\\")) pending = `${line.slice(0, -1)} `;
    else {
      instructions.push(line);
      pending = "";
    }
  }
  const stages = [];
  for (const line of instructions) {
    const from = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?\s*$/iu.exec(
      line,
    );
    if (from)
      stages.push({
        ref: from[1],
        name: from[2]?.toLowerCase() ?? null,
        body: [],
      });
    else stages.at(-1)?.body.push(line);
  }
  return stages;
}

const DIGEST_PINNED = /^[^\s@]+@sha256:[0-9a-f]{64}$/u;
const copyFrom = (line) =>
  /^COPY\s+(?:--\S+\s+)*--from=(\S+)/iu.exec(line)?.[1];
const copySources = (line) =>
  line
    .split(/\s+/u)
    .slice(1)
    .filter((word) => !word.startsWith("--"))
    .slice(0, -1);

// What is wrong with the images a Dockerfile names, against the two images
// the project already pins elsewhere.
function pinProblems(source, nodeImage, dockerImage) {
  const stages = parseDockerfile(source);
  const names = new Set();
  const problems = [];
  const external = [];
  for (const stage of stages) {
    if (!names.has(stage.ref) && stage.ref !== "scratch")
      external.push({ ref: stage.ref, where: "FROM" });
    for (const line of stage.body) {
      const from = copyFrom(line);
      if (from && !names.has(from.toLowerCase()) && !/^\d+$/u.test(from))
        external.push({ ref: from, where: "COPY --from" });
    }
    if (stage.name) names.add(stage.name);
  }
  for (const { ref, where } of external)
    if (!DIGEST_PINNED.test(ref))
      problems.push(`${where} ${ref} is not pinned by digest`);
  if (stages[0]?.ref !== nodeImage)
    problems.push(`the first stage is ${stages[0]?.ref}, not $NODE_IMAGE`);
  const copied = external
    .filter((entry) => entry.where === "COPY --from")
    .map((entry) => entry.ref);
  if (copied.length === 0) problems.push("no COPY --from the Docker image");
  for (const ref of copied)
    if (ref !== dockerImage)
      problems.push(`COPY --from ${ref} is not the docker chunks' dind image`);
  return problems;
}

const dindImageOf = (text) =>
  /^ {4}- name: (docker:\S+-dind@sha256:[0-9a-f]{64})\s*$/mu.exec(
    topBlock(text, ".chunk_docker").join("\n"),
  )?.[1];

describe("ci/test-image/Dockerfile (points 1 and 2)", () => {
  const source = read(DOCKERFILE);
  const stages = parseDockerfile(source);
  const stage = (name) => stages.find((entry) => entry.name === name);

  it("has the two named targets, `test` first", () => {
    expect(stages.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(["test", "test-docker"]),
    );
    expect(stages.findIndex((entry) => entry.name === "test")).toBeLessThan(
      stages.findIndex((entry) => entry.name === "test-docker"),
    );
  });

  it("puts jq, poppler-utils and fonts-liberation in `test`", () => {
    const body = stage("test")?.body.join("\n") ?? "";
    expect(body).toMatch(/\bjq\b/u);
    expect(body).toMatch(/poppler-utils/u);
    expect(body).toMatch(/fonts-liberation/u);
  });

  it("keeps the Docker client and Compose plugin out of `test`", () => {
    const body = stage("test")?.body.join("\n") ?? "";
    expect(stage("test")).toBeDefined();
    expect(body).not.toMatch(/COPY\s+--from/iu);
    expect(body).not.toMatch(/docker/iu);
  });

  it("builds `test-docker` on `test` and copies the client and the Compose plugin from the Docker image", () => {
    const target = stage("test-docker");
    expect(target?.ref).toBe("test");
    const sources = (target?.body ?? [])
      .filter((line) => copyFrom(line))
      .flatMap(copySources);
    expect(
      sources.some((path) => /\/docker$/u.test(path)),
      `a docker binary in ${sources}`,
    ).toBe(true);
    expect(
      sources.some((path) => /\/docker-compose$/u.test(path)),
      `docker-compose in ${sources}`,
    ).toBe(true);
  });

  it("pins every outside image by digest, to the images the project already pins", () => {
    const ci = read(".gitlab-ci.yml");
    expect(NODE_IMAGE_REF).toMatch(DIGEST_PINNED);
    for (const file of FILES) {
      const dind = dindImageOf(read(file));
      expect(dind, `the dind service in ${file}`).toBeDefined();
      expect(pinProblems(source, NODE_IMAGE_REF, dind), file).toEqual([]);
    }
    expect(ci).toContain(NODE_IMAGE_REF);
  });

  // The checking logic on a Dockerfile written to the specification, so the
  // alterations below are the only thing that can be wrong with it.
  const NODE = `node:22-bookworm@sha256:${"1".repeat(64)}`;
  const DIND = `docker:29.0.0-dind@sha256:${"2".repeat(64)}`;
  const GOOD = [
    `FROM ${NODE} AS test`,
    "RUN apt-get update && apt-get install -y --no-install-recommends jq poppler-utils fonts-liberation",
    "FROM test AS test-docker",
    `COPY --from=${DIND} /usr/local/bin/docker /usr/local/bin/docker`,
    `COPY --from=${DIND} /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose`,
    "",
  ].join("\n");

  it("is judged right on a Dockerfile that follows the specification", () => {
    expect(pinProblems(GOOD, NODE, DIND)).toEqual([]);
  });

  it("is judged wrong when one image is bumped without the other, or left unpinned", () => {
    const bumped = "c".repeat(64);
    expect(
      pinProblems(GOOD.replaceAll("1".repeat(64), bumped), NODE, DIND),
    ).not.toEqual([]);
    expect(
      pinProblems(GOOD, NODE.replace("1".repeat(64), bumped), DIND),
    ).not.toEqual([]);
    expect(
      pinProblems(GOOD.replaceAll("2".repeat(64), bumped), NODE, DIND),
    ).not.toEqual([]);
    expect(
      pinProblems(GOOD, NODE, DIND.replace("2".repeat(64), bumped)),
    ).not.toEqual([]);
    expect(
      pinProblems(GOOD.replace(`@sha256:${"1".repeat(64)}`, ""), NODE, DIND),
    ).not.toEqual([]);
    expect(
      pinProblems(
        GOOD.replace(`--from=${DIND}`, "--from=docker:29.0.0-dind"),
        NODE,
        DIND,
      ),
    ).not.toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Point 3: `test_image` builds and pushes both targets, run against a stub docker.
// ---------------------------------------------------------------------------

const ciText = read(".gitlab-ci.yml");
const jobScript = (name) => {
  const lines = jobBlock(name, ciText).split("\n");
  const at = lines.findIndex((line) => /^ {2}script:\s*$/u.test(line));
  expect(at, `${name} has a script`).toBeGreaterThan(-1);
  return listItems(lines.slice(at + 1), 4, () => "").join("\n");
};

const DOCKER_LOG = `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_DOCKER_LOG"
digest() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
case "$1" in
  login) cat > /dev/null ;;
  pull)
    case "$STUB_PULL" in
      present) exit 0 ;;
      "") for last; do :; done
          echo "Error response from daemon: failed to resolve reference \"$last\": $last: not found" >&2; exit 1 ;;
      *) echo "$STUB_PULL" >&2; exit 1 ;;
    esac ;;
  push) for last; do :; done; echo "latest: digest: sha256:$(digest "$last") size: 1" ;;
  image | inspect) for last; do :; done; echo "\${last%%:*}@sha256:$(digest "$last")" ;;
esac
exit 0
`;

function runTestImage({ pull = "" } = {}) {
  const directory = temp("orbit-test-image-job-");
  const bin = join(directory, "bin");
  mkdirSync(bin);
  for (const [name, path] of Object.entries(BASE_PATHS))
    symlinkSync(path, join(bin, name));
  executable(join(bin, "docker"), DOCKER_LOG);
  mkdirSync(join(directory, "ci", "test-image"), { recursive: true });
  copyFileSync(join(ROOT, DOCKERFILE), join(directory, DOCKERFILE));
  const log = join(directory, "docker.log");
  writeFileSync(log, "");
  const result = spawnSync("/bin/sh", ["-c", jobScript("test_image")], {
    cwd: directory,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: bin,
      HOME: directory,
      CI_REGISTRY: "registry.example.test",
      CI_REGISTRY_IMAGE: "registry.example.test/ai/orbit",
      CI_REGISTRY_USER: "ci-user",
      CI_REGISTRY_PASSWORD: "TEST-NOT-A-REAL-PASSWORD",
      STUB_DOCKER_LOG: log,
      STUB_PULL: pull,
    },
  });
  expect(result.error, String(result.error)).toBeUndefined();
  const digestFile = join(directory, "test-image-digest.txt");
  return {
    result,
    calls: readFileSync(log, "utf8").split("\n").filter(Boolean),
    digests: existsSync(digestFile)
      ? readFileSync(digestFile, "utf8").split("\n").filter(Boolean)
      : null,
  };
}

const flag = (call, ...names) => {
  const words = call.split(/\s+/u);
  for (const [index, word] of words.entries()) {
    for (const name of names) {
      if (word === name) return words[index + 1];
      if (word.startsWith(`${name}=`)) return word.slice(name.length + 1);
    }
  }
  return undefined;
};
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

describe("test_image builds and pushes both targets (point 3)", () => {
  const run = runTestImage();
  const builds = run.calls.filter((call) => /(^|\s)build(\s|$)/u.test(call));
  const built = Object.fromEntries(
    builds.map((call) => [flag(call, "--target"), flag(call, "--tag", "-t")]),
  );
  const pushes = run.calls
    .filter((call) => call.startsWith("push "))
    .map((call) => call.split(/\s+/u).at(-1));
  const content = sha256(readFileSync(join(ROOT, DOCKERFILE)));

  it("succeeds", () => {
    expect(run.result.status, run.result.stderr).toBe(0);
  });

  it("builds the `test` and `test-docker` targets, one build each", () => {
    expect(builds.map((call) => flag(call, "--target")).sort()).toEqual([
      "test",
      "test-docker",
    ]);
  });

  it("gives each target its own tag under the project's test-image repository, naming the Dockerfile's content", () => {
    const tags = Object.values(built);
    expect(new Set(tags).size).toBe(2);
    for (const tag of tags) {
      expect(tag.startsWith("registry.example.test/ai/orbit/test-image")).toBe(
        true,
      );
      expect(tag).toContain(content.slice(0, 16));
    }
  });

  it("pushes both tags", () => {
    expect(pushes).toHaveLength(2);
    expect([...pushes].sort()).toEqual(Object.values(built).sort());
  });

  it("saves one `<target> <digest>` line per target in test-image-digest.txt", () => {
    expect(run.digests, "test-image-digest.txt was written").not.toBeNull();
    expect(run.digests).toHaveLength(2);
    const byTarget = Object.fromEntries(
      run.digests.map((line) => line.split(/\s+/u)),
    );
    expect(Object.keys(byTarget).sort()).toEqual(["test", "test-docker"]);
    for (const [target, tag] of Object.entries(built)) {
      expect(byTarget[target], `${target} line`).toMatch(
        /sha256:[0-9a-f]{64}$/u,
      );
      expect(byTarget[target]).toContain(sha256(tag));
    }
  });
});

describe("test_image pushes a tag once (point 3)", () => {
  const isBuild = (call) => /(^|\s)build(\s|$)/u.test(call);
  const isPush = (call) => call.startsWith("push ");

  it("builds and pushes both targets when the registry says the tag is not found", () => {
    const run = runTestImage();
    expect(run.result.status, run.result.stderr).toBe(0);
    expect(run.calls.filter(isBuild)).toHaveLength(2);
    expect(run.calls.filter(isPush)).toHaveLength(2);
  });

  describe("the tag is already in the registry (pull succeeds)", () => {
    const run = runTestImage({ pull: "present" });
    it("succeeds and builds nothing", () => {
      expect(run.result.status, run.result.stderr).toBe(0);
      expect(run.calls.filter(isBuild)).toEqual([]);
    });
    it("pushes nothing", () => {
      expect(run.calls.filter(isPush)).toEqual([]);
    });
    it("writes the existing digest of each target to test-image-digest.txt", () => {
      expect(run.digests, "test-image-digest.txt was written").not.toBeNull();
      expect(run.digests).toHaveLength(2);
      const byTarget = Object.fromEntries(
        run.digests.map((line) => line.split(/\s+/u)),
      );
      expect(Object.keys(byTarget).sort()).toEqual(["test", "test-docker"]);
      for (const [target, digest] of Object.entries(byTarget))
        expect(digest, target).toMatch(/@sha256:[0-9a-f]{64}$/u);
    });
  });

  describe.each([
    "connection refused",
    "denied: requested access",
    'error getting credentials - err: exec: "docker-credential-x": executable file not found in $PATH',
    "404 page not found",
  ])(
    "any other pull error (%s)",
    (message) => {
      const run = runTestImage({ pull: message });
      it("exits non-zero and prints the error", () => {
        expect(run.result.status).not.toBe(0);
        expect(`${run.result.stdout}${run.result.stderr}`).toContain(message);
      });
      it("builds and pushes nothing", () => {
        expect(run.calls.filter(isBuild)).toEqual([]);
        expect(run.calls.filter(isPush)).toEqual([]);
      });
    },
  );
});

// ---------------------------------------------------------------------------
// Point 4: where `test_image` runs.
// ---------------------------------------------------------------------------

describe("test_image rules (point 4)", () => {
  const ci = readCi();
  const templates = [
    readFileSync(
      join(
        ROOT,
        "scripts/test-support/fixtures/backmerge-skip-v3-ci-template.yml",
      ),
      "utf8",
    ),
    readFileSync(
      join(
        ROOT,
        "scripts/test-support/fixtures/dev-landing-v1-ci-template.yml",
      ),
      "utf8",
    ),
  ];
  const verdict = (env) =>
    pipelineOf(env, ci, templates).jobs?.test_image ?? null;

  it("keeps the Dockerfile as its one changes path", () => {
    expect(jobBlock("test_image", ciText)).toMatch(
      /changes:\n\s+paths:\n\s+- ci\/test-image\/Dockerfile\n/u,
    );
  });

  it.each(Object.keys(BATCH_EVENTS))(
    "runs on %s (a merge request into a batch branch, Dockerfile changed)",
    (event) => {
      expect(verdict(BATCH_EVENTS[event])).toBe("run");
    },
  );

  it.each(Object.keys(BATCH_EVENTS))(
    "is decided by a rule that carries the Dockerfile `changes` condition on %s",
    (event) => {
      const env = {
        ...BATCH_EVENTS[event],
        ...workflowOf(BATCH_EVENTS[event], ci, templates),
      };
      const rule = effectiveRules("test_image", ci, templates).find(
        (candidate) =>
          candidate.if === undefined || evaluate(candidate.if, env),
      );
      expect(rule?.when ?? "on_success").not.toBe("never");
      expect(rule?.changes).toBeTruthy();
    },
  );

  it.each(Object.keys(BATCH_EVENTS))(
    "does not run on %s when the Dockerfile did not change",
    (event) => {
      expect(
        verdict({ ...BATCH_EVENTS[event], EMPTY_DIFF: "true" }),
      ).toBeNull();
    },
  );

  // The verdicts before this change, which must not move.
  const RUNS = new Set([
    "mrIntoDev",
    "mrIntoDevAcceptanceLabel",
    "mrFromBatchIntoDev",
    "mrFromBatchBIntoDev",
    "mrIntoPreview",
    "mrIntoMain",
    "mrIntoHotfix",
    "mrIntoBatchLookalike",
    "mrIntoBatchPrefix",
    "backMergePreviewIntoDev",
    "backMergeMainIntoPreview",
    "pushPreview",
    "pushHotfix",
    "apiOnWorkingBranch",
    "webOnDev",
  ]);
  it.each(Object.keys(OTHER_EVENTS))("keeps its other rules: %s", (event) => {
    expect(verdict(OTHER_EVENTS[event]) === "run").toBe(RUNS.has(event));
  });

  it("still skips a hotfix merge request into preview", () => {
    const env = {
      CI_PIPELINE_SOURCE: "merge_request_event",
      CI_MERGE_REQUEST_SOURCE_BRANCH_NAME: "hotfix/1.2",
      CI_MERGE_REQUEST_TARGET_BRANCH_NAME: "preview",
    };
    expect(verdict(env)).toBeNull();
  });
});
