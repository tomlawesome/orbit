// Tests for R-1997-1 (#1943): every reply the pin check reads from a registry
// -- the anonymous token, each tag-list page, each manifest, index and config
// -- is read with a size cap of 8 MiB counted as bytes arrive. An oversized
// reply is an ordinary registry failure, so the check reports "could not
// check" (exit 2), never "current" and never "behind". No test touches the
// network: fetch is replaced by a fake that answers by URL; oversized bodies
// are streams that repeat one shared 1 MiB chunk, so nothing big is held.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { dockerListTags, dockerTagPublishedAt, runSidecarPins } from "./sidecar-pins.mjs";

const MIB = 1024 * 1024;
const CAP = 8 * MIB;
// Spaces: harmless if a reader parses them, and one buffer serves every chunk.
const CHUNK = new Uint8Array(MIB).fill(0x20);

const REPOSITORY = "ollama/ollama";
const TAG = "0.34.0";
const SECRET_TOKEN = "anon-token-do-not-leak";

const AMD64_MANIFEST = `sha256:${"1".repeat(64)}`;
const AMD64_CONFIG = `sha256:${"a".repeat(64)}`;
const AMD64_CREATED = "2026-11-20T10:11:12Z";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// --- fake registry -----------------------------------------------------------

function jsonResponse(body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", ...headers },
  });
}

// A body that yields `chunks` copies of CHUNK. `stats` shows how much of it
// the reader pulled and whether it was cancelled. With `stall`, it never ends
// after the last chunk. It errors when the request's signal aborts, as a real
// fetch body does.
function chunkStream({ chunks, signal, stall = false, first }) {
  const stats = { pulls: 0, cancelled: false };
  const body = new ReadableStream({
    start(controller) {
      signal?.addEventListener(
        "abort",
        () => {
          try {
            controller.error(signal.reason);
          } catch {
            /* already closed or cancelled */
          }
        },
        { once: true },
      );
    },
    pull(controller) {
      if (first && stats.pulls === 0) {
        stats.pulls += 1;
        controller.enqueue(new TextEncoder().encode(first));
        return undefined;
      }
      if (stats.pulls >= chunks) {
        if (stall) return new Promise(() => {});
        controller.close();
        return undefined;
      }
      stats.pulls += 1;
      controller.enqueue(CHUNK);
      return undefined;
    },
    cancel() {
      stats.cancelled = true;
    },
  });
  return { body, stats };
}

// How an oversized reply presents itself.
//   declared:    an honest content-length over the cap
//   streamed:    no content-length at all
//   understated: a content-length far below what really arrives
const MODES = ["declared", "streamed", "understated"];

function oversized(mode, init, extraHeaders = {}) {
  const chunks = mode === "declared" ? 9 : 64;
  const { body, stats } = chunkStream({ chunks, signal: init?.signal });
  const headers = { "content-type": "application/json", ...extraHeaders };
  if (mode === "declared") headers["content-length"] = String(chunks * MIB);
  if (mode === "understated") headers["content-length"] = "100";
  return { response: new Response(body, { status: 200, headers }), stats };
}

// Replaces globalThis.fetch. `answer(url, init)` returns a Response (or throws).
function stubFetch(answer) {
  const requests = [];
  vi.stubGlobal("fetch", async (input, init) => {
    const url = typeof input === "string" ? input : (input.url ?? String(input));
    requests.push(url);
    return answer(url, init);
  });
  return requests;
}

const isToken = (url) => url.includes("/token");
const isTagManifest = (url) => url.endsWith(`/manifests/${TAG}`);
const isAmd64Manifest = (url) => url.endsWith(`/${AMD64_MANIFEST}`);
const isConfig = (url) => url.endsWith(`/${AMD64_CONFIG}`);
const isTagListPage1 = (url) => url.includes("/tags/list") && !url.includes("last=");
const isTagListPage2 = (url) => url.includes("/tags/list") && url.includes("last=");

function index() {
  return {
    schemaVersion: 2,
    manifests: [{ digest: AMD64_MANIFEST, platform: { os: "linux", architecture: "amd64" } }],
  };
}

// A healthy registry. `broken(url, init)` may return a Response to replace one
// reply, or undefined to leave it healthy.
function healthyRegistry(broken) {
  return (url, init) => {
    const replaced = broken?.(url, init);
    if (replaced !== undefined) return replaced;
    if (isToken(url)) return jsonResponse({ token: SECRET_TOKEN });
    if (isTagManifest(url)) return jsonResponse(index());
    if (isAmd64Manifest(url)) return jsonResponse({ schemaVersion: 2, config: { digest: AMD64_CONFIG } });
    if (isConfig(url)) return jsonResponse({ created: AMD64_CREATED });
    if (isTagListPage1(url)) {
      return jsonResponse(
        { name: REPOSITORY, tags: ["0.33.3", "0.34.0"] },
        { link: `</v2/${REPOSITORY}/tags/list?n=100&last=0.34.0>; rel="next"` },
      );
    }
    if (isTagListPage2(url)) return jsonResponse({ name: REPOSITORY, tags: ["0.35.0"] });
    return new Response("not found", { status: 404 });
  };
}

// Asserts the refusal is the cap's, in the words of spec item 5: it names the
// call and the cap, and carries neither a query string nor the token.
async function expectRefused(promise, callPattern) {
  const error = await promise.then(
    () => null,
    (caught) => caught,
  );
  expect(error, "the read must be refused").toBeInstanceOf(Error);
  expect(error.message).toMatch(/8\s?MiB|8388608|8,388,608/iu);
  expect(error.message).toMatch(callPattern);
  expect(error.message).not.toContain("?");
  expect(error.message).not.toContain("scope=");
  expect(error.message).not.toContain("last=");
  expect(error.message).not.toContain(SECRET_TOKEN);
}

// What each mode must show about the body stream.
function expectNotReadToTheEnd(mode, stats) {
  if (mode === "declared") {
    // Refused on the header: at most the one chunk a stream prefetches.
    expect(stats.pulls).toBeLessThanOrEqual(2);
  } else {
    // Refused soon after the cap, not after the 64 MiB on offer.
    expect(stats.pulls).toBeLessThanOrEqual(CAP / MIB + 2);
    expect(stats.cancelled).toBe(true);
  }
}

// --- the three readers refuse ------------------------------------------------

describe("dockerTagPublishedAt: an oversized reply is refused", () => {
  const STEPS = [
    ["the anonymous token reply", isToken, /token/iu],
    ["the tag manifest or index reply", isTagManifest, /manifest/iu],
    ["the linux/amd64 manifest reply", isAmd64Manifest, /manifest/iu],
    ["the image config reply", isConfig, /config/iu],
  ];

  describe.each(MODES)("content-length: %s", (mode) => {
    it.each(STEPS)("refuses %s and reads no further", async (_label, matches, callPattern) => {
      let stats;
      const requests = stubFetch(
        healthyRegistry((url, init) => {
          if (!matches(url)) return undefined;
          const made = oversized(mode, init);
          stats = made.stats;
          return made.response;
        }),
      );

      await expectRefused(dockerTagPublishedAt(REPOSITORY, TAG), callPattern);

      expectNotReadToTheEnd(mode, stats);
      // The refused reply was the last thing asked for.
      expect(matches(requests.at(-1))).toBe(true);
    });
  });
});

describe("dockerListTags: an oversized reply is refused", () => {
  const STEPS = [
    ["the anonymous token reply", isToken, /token/iu],
    ["the first tag-list page", isTagListPage1, /tag list/iu],
    ["a later tag-list page", isTagListPage2, /tag list/iu],
  ];

  describe.each(MODES)("content-length: %s", (mode) => {
    it.each(STEPS)("refuses %s and reads no further", async (_label, matches, callPattern) => {
      let stats;
      const requests = stubFetch(
        healthyRegistry((url, init) => {
          if (!matches(url)) return undefined;
          const made = oversized(mode, init);
          stats = made.stats;
          return made.response;
        }),
      );

      await expectRefused(dockerListTags(REPOSITORY), callPattern);

      expectNotReadToTheEnd(mode, stats);
      expect(matches(requests.at(-1))).toBe(true);
    });
  });
});

// --- behaviour under the cap is unchanged ------------------------------------

describe("replies under the cap still work", () => {
  it("reads the build time of a tag whose replies arrive as streams with no content-length", async () => {
    const encoder = new TextEncoder();
    const streamed = (body) => {
      const bytes = encoder.encode(JSON.stringify(body));
      const half = Math.floor(bytes.length / 2);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.slice(0, half));
            controller.enqueue(bytes.slice(half));
            controller.close();
          },
        }),
        { status: 200 },
      );
    };
    stubFetch((url) => {
      if (isToken(url)) return streamed({ token: SECRET_TOKEN });
      if (isTagManifest(url)) return streamed(index());
      if (isAmd64Manifest(url)) return streamed({ config: { digest: AMD64_CONFIG } });
      if (isConfig(url)) return streamed({ created: AMD64_CREATED });
      return new Response("", { status: 404 });
    });

    await expect(dockerTagPublishedAt(REPOSITORY, TAG)).resolves.toBe(AMD64_CREATED);
  });

  it("reads a multi-page tag list whose pages are well over 1 MiB", async () => {
    // About 2 MiB of padding per page, honest content-length, under the cap.
    const pad = "x".repeat(2 * MIB);
    const withPad = (body, headers) => {
      const text = JSON.stringify({ ...body, pad });
      return new Response(text, {
        status: 200,
        headers: { "content-length": String(Buffer.byteLength(text)), ...headers },
      });
    };
    stubFetch((url) => {
      if (isToken(url)) return jsonResponse({ token: SECRET_TOKEN });
      if (isTagListPage1(url)) {
        return withPad(
          { tags: ["0.33.3", "0.34.0"] },
          { link: `</v2/${REPOSITORY}/tags/list?n=100&last=0.34.0>; rel="next"` },
        );
      }
      if (isTagListPage2(url)) return withPad({ tags: ["0.35.0"] });
      return new Response("", { status: 404 });
    });

    await expect(dockerListTags(REPOSITORY)).resolves.toEqual(["0.33.3", "0.34.0", "0.35.0"]);
  });

  it("still reports an HTTP failure by its status", async () => {
    stubFetch(healthyRegistry((url) => (isTagListPage1(url) ? new Response("", { status: 503 }) : undefined)));
    await expect(dockerListTags(REPOSITORY)).rejects.toThrow(/HTTP 503/u);
  });

  it("still rejects a reply that is not JSON", async () => {
    stubFetch(healthyRegistry((url) => (isConfig(url) ? new Response("<html>nope</html>", { status: 200 }) : undefined)));
    await expect(dockerTagPublishedAt(REPOSITORY, TAG)).rejects.toThrow();
  });
});

// --- the time limit still covers the body ------------------------------------

describe("the time limit covers the whole read, body included", () => {
  it("gives up on a tag-list body that starts and then stalls", async () => {
    // Stand in for the 30 s limit: any timeout signal fires after 50 ms.
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const controller = new AbortController();
      // eslint-disable-next-line no-restricted-syntax -- the limit under test, scaled down: this timer IS the time limit the read must obey, not a wait in the test
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 50);
      return controller.signal;
    });
    stubFetch(
      healthyRegistry((url, init) => {
        if (!isTagListPage1(url)) return undefined;
        const { body } = chunkStream({ chunks: 0, signal: init?.signal, stall: true, first: '{"tags":["0.1.0"' });
        return new Response(body, { status: 200 });
      }),
    );

    await expect(dockerListTags(REPOSITORY)).rejects.toThrow();
  }, 4000);
});

// --- the check reports it as could-not-check ---------------------------------

describe("the check command (runSidecarPins with the real registry readers)", () => {
  // The CLI's registry readers are the module's own defaults, so this drives
  // runSidecarPins in-process with fetch stubbed, and injects only the
  // docker-resolve step (not a registry read) and the clock.
  const LIVE_DATE = "2099-12-31";
  const TODAY = "2026-11-27";
  const NOW = new Date("2026-11-27T12:00:00.000Z");
  const OLLAMA_DIGEST = `sha256:${"7".repeat(64)}`;
  const OLLAMA_INDEX = `sha256:${"e".repeat(64)}`;
  const BASE_DIGEST = `sha256:${"5".repeat(64)}`;
  const BASE_INDEX = `sha256:${"6".repeat(64)}`;

  const scratch = [];
  afterEach(() => {
    while (scratch.length > 0) rmSync(scratch.pop(), { recursive: true, force: true });
  });

  function image(overrides) {
    return {
      platform: "linux/amd64",
      updateOwner: "Orbit maintainers",
      resolvedOn: "2026-08-30",
      reviewBy: LIVE_DATE,
      license: "MIT",
      ...overrides,
    };
  }

  function policy() {
    const owner = { updateOwner: "Orbit maintainers", reviewBy: LIVE_DATE };
    return {
      schemaVersion: 1,
      scanner: {
        name: "Trivy",
        version: "0.72.0",
        image: `aquasec/trivy@sha256:${"a".repeat(64)}`,
        license: "Apache-2.0",
        source: "https://github.com/aquasecurity/trivy/releases/tag/v0.72.0",
        ...owner,
      },
      attestationActions: [
        {
          name: "actions/attest",
          version: "v4.2.2",
          commit: "c".repeat(40),
          license: "MIT",
          source: "https://github.com/actions/attest/releases/tag/v4.2.2",
          ...owner,
        },
      ],
      dependencyReviewActions: [
        {
          name: "actions/dependency-review-action",
          version: "v5.0.0",
          commit: "d".repeat(40),
          license: "MIT",
          source: "https://github.com/actions/dependency-review-action/releases/tag/v5.0.0",
          ...owner,
        },
      ],
      thresholds: {
        sourceVulnerabilities: ["HIGH", "CRITICAL"],
        sourceSecrets: ["UNKNOWN", "LOW", "MEDIUM", "HIGH", "CRITICAL"],
        imageVulnerabilities: ["HIGH", "CRITICAL"],
      },
      exceptions: [],
      containerImages: [
        image({
          name: "Orbit base image",
          tag: "ghcr.io/tomlawesome/orbit-base-image:latest",
          reference: `ghcr.io/tomlawesome/orbit-base-image:latest@${BASE_DIGEST}`,
          indexDigest: BASE_INDEX,
          locations: ["Dockerfile"],
          source: "https://gitlab.tomlawson.io/ai/orbit-base-image",
          registry: "https://github.com/tomlawesome/orbit/pkgs/container/orbit-base-image",
          licenseSource: "https://github.com/nodejs/node/blob/main/LICENSE",
        }),
        image({
          name: "Ollama optional local AI service",
          tag: "ollama/ollama:0.33.3",
          reference: `ollama/ollama:0.33.3@${OLLAMA_DIGEST}`,
          indexDigest: OLLAMA_INDEX,
          locations: ["docker-compose.yml"],
          source: "https://github.com/ollama/ollama",
          registry: "https://hub.docker.com/r/ollama/ollama",
          licenseSource: "https://github.com/ollama/ollama/blob/main/LICENSE",
        }),
      ],
      mutableImageReferences: [],
    };
  }

  function writeFile(repoDir, relativePath, content) {
    const path = join(repoDir, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, "utf8");
  }

  async function runCheck() {
    const repoDir = mkdtempSync(join(tmpdir(), "orbit-sidecar-pins-cap-"));
    scratch.push(repoDir);
    const document = policy();
    writeFile(repoDir, "Dockerfile", `FROM ${document.containerImages[0].reference} AS base\n`);
    writeFile(
      repoDir,
      "docker-compose.yml",
      `services:\n  ollama:\n    image: ${document.containerImages[1].reference}\n`,
    );
    const policyPath = join(repoDir, "policy.json");
    writeFileSync(policyPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");

    const output = [];
    const status = await runSidecarPins(["check", "--policy", policyPath], {
      repoDir,
      today: TODAY,
      now: NOW,
      resolveTag: async () => ({ indexDigest: OLLAMA_INDEX, platformDigest: OLLAMA_DIGEST }),
      write: (text) => output.push(text),
      writeError: (text) => output.push(text),
    });
    return { status, text: output.join("") };
  }

  it("is behind (exit 1) when the registry answers normally with a newer release built a week ago", async () => {
    stubFetch(healthyRegistry((url) => (isTagListPage2(url) ? jsonResponse({ tags: [] }) : undefined)));
    const { status, text } = await runCheck();
    expect(status).toBe(1);
    expect(text).toMatch(/0\.34\.0/u);
  });

  describe.each(MODES)("content-length: %s", (mode) => {
    it.each([
      ["the token reply", isToken],
      ["the tag-list page", isTagListPage1],
      ["the tag manifest or index reply", isTagManifest],
      ["the image config reply", isConfig],
    ])("exits 2, not 0 or 1, when %s is oversized", async (_label, matches) => {
      stubFetch(
        healthyRegistry((url, init) => {
          if (isTagListPage1(url) && !matches(url)) {
            // Keep the walk to one page so the later steps are reached.
            return jsonResponse({ tags: ["0.33.3", "0.34.0"] });
          }
          return matches(url) ? oversized(mode, init).response : undefined;
        }),
      );

      const { status, text } = await runCheck();

      expect(status).toBe(2);
      // The report says why: the cap, not a parse failure on a cut-off body.
      expect(text).toMatch(/8\s?MiB|8388608|8,388,608/iu);
      expect(text).not.toMatch(/nothing is behind/iu);
      expect(text).not.toContain(SECRET_TOKEN);
    });
  });
});
