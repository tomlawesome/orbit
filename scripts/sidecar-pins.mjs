// Keep the pinned sidecar images honest (#771).
//
// A digest pin is frozen by design; the advisory database is not. So the gap
// between "what we pin" and "what upstream ships" does not announce itself --
// it accumulates, and an operator's deployment carries it. Nothing in Orbit
// looked at the sidecars until this: `Base image freshness` covers only
// `ghcr.io/tomlawesome/orbit-base-image`, and Dependabot cannot read the
// bespoke JSON in `.github/supply-chain-policy.json` at all.
//
// Four ways a sidecar pin can be behind, and the report says which, because
// the remedies differ:
//
//   0. Drift. A pin lives in two places -- a file (`docker-compose.yml`,
//      `tests/oidc/Dockerfile`, `tests/dkim-dns/Dockerfile`,
//      `scripts/test-integration.mjs`) and the policy
//      -- and they disagree. This is what a Dependabot bump looks like before
//      anyone runs `sync`. Needs no network, so CI runs it on every pull
//      request.
//   1. The tag moved. Upstream republished; the tag we pinned from now
//      resolves elsewhere. Remedy: re-pin both places, which `sync` does.
//      A moved linux/amd64 manifest follows the same minimum release age as
//      axis 3 (#2120): built less than MINIMUM_RELEASE_AGE_DAYS ago it is
//      `cooling` (not behind; `requiredFrom` says when it is required),
//      otherwise `moved`. It fails strict: an unreadable build time is
//      `unreachable`; a missing, unparsable or future time counts as old
//      enough. An index-only move is `moved` at once. `--red` switches the
//      age rule off here too.
//   2. The pinned image's own packages are stale. The digest is still current
//      but its distribution has published fixes since it was built. There is
//      nothing to re-pin to: either upstream rebuilds, or each pending upgrade
//      becomes a named expiring entry in the policy's `exceptions[]` (#740,
//      #1950). The entry has `kind: "stale-package"` and names `image` (the
//      pin's tag), `package`, `installedVersion` and `availableVersion`, plus
//      `owner`, `rationale`, `expiresOn` and `trackingIssue`. An upgrade is
//      covered only when all four naming fields match, so a newer available
//      version, or an unparseable upgrade line, is still stale. When every
//      pending upgrade is covered the status is `excepted`, which is not
//      behind; an entry that matches nothing is reported as unused.
//   3. Upstream has published a newer stable release, and the tag we pinned
//      has *not* moved -- it still resolves to exactly the manifest we think
//      it does, so axis 1 has nothing to say. A digest pin only ever answers
//      "is this the tag I already named still what I think it is"; it cannot
//      answer "has something newer shipped", because it was never told what
//      "newer" would look like. This is why `ollama/ollama` pinned at 0.33.3
//      read as current for months after 0.34.0 and 0.34.1 shipped (#1042):
//      nothing ever asked upstream's tag list the question. Remedy: bump the
//      tag to the new release, resolve its digest, and run `sync`. A rolling
//      tag with no version in it (`node:24-alpine`, `postgres:18-alpine`) has
//      nothing to compare, so this axis is skipped for it; a pre-release or
//      differently-suffixed tag (`-rc*`, `-SNAPSHOT`, `-rocm`, `-slim`, ...)
//      is never offered as the upgrade.
//
//      A newer release is required only once its image is at least
//      MINIMUM_RELEASE_AGE_DAYS old (#1997), the rule version bumps follow: a
//      minimum release age, as Renovate's `minimumReleaseAge`. The age is the
//      `created` time in the tag's linux/amd64 image config. Newer releases
//      are asked about newest first; the first old-enough one is the required
//      release (`behind`). When every newer release is younger, the status is
//      `cooling`: not behind and not blind, naming the newest young release
//      (`coolingVersion`, `coolingTag`) and when it becomes required
//      (`requiredFrom`). It fails strict: an unreadable build time is
//      `unreachable`; a missing, unparsable or future time counts as old
//      enough; after 10 young releases the next is required unasked.
//      `--red` runs this axis with the age rule switched off.
//
// `sync` order (#1551): move the pin first, then sync. `sync` records the tag's
// current index digest and today's date only when the pinned digest is that
// index's linux/amd64 manifest. A pin whose manifest is not in the current
// index is skipped with a line saying so, and its policy entry is left alone.
// `check` flags the opposite mistake: a pin that names the multi-platform index
// rather than the linux/amd64 manifest.
//
// Nothing is committed automatically. This reports, and a person acts.
//
// The Orbit base image is deliberately out of scope. Its digest comes from its
// own build pipeline at `gitlab.tomlawson.io/ai/orbit-base-image`, not from a
// registry tag anybody here should re-resolve, and #708 owns its freshness.

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { fetchJson } from "./bounded-fetch.mjs";
import { ORBIT_DIGEST_PATTERN, ORBIT_DIGEST_TOKEN_PATTERN } from "./release-metadata-patterns.mjs";
import { validateSupplyChainPolicy } from "./supply-chain-policy.mjs";

const REPO_DIR = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_POLICY_PATH = ".github/supply-chain-policy.json";

// The one entry this tool never touches: #708's, and its digest must come from
// its own pipeline rather than from re-resolving a registry tag here.
export const BASE_IMAGE_TAG_PREFIX = "ghcr.io/tomlawesome/orbit-base-image";

const HEX = "0123456789abcdef";

// Long enough for a slow registry, short enough that a wedged call fails the
// job rather than burning its whole timeout.
const RESOLVE_TIMEOUT_MS = 120_000;
// Axis 2 pulls the image first, and ollama and tika are large.
const SIMULATE_TIMEOUT_MS = 600_000;
// One HTTP round trip; a wedged registry should not hang the whole check.
const REGISTRY_FETCH_TIMEOUT_MS = 30_000;
// Docker Hub paginates tags/list at ~100 per page; ollama alone has 1000+
// tags, so this is a real cap, not a formality, but still far more than any
// repo here has ever needed.
const MAX_TAG_LIST_PAGES = 20;

// The standing rule for version bumps: take the newest release that is at
// least 3 days old, unless a newer one fixes a vulnerability (owner,
// 2026-10-28). The upstream-release axis follows the same rule (#1997); a
// vulnerable pin is the image scan's job, not this check's.
export const MINIMUM_RELEASE_AGE_DAYS = 3;
const MINIMUM_RELEASE_AGE_MS = MINIMUM_RELEASE_AGE_DAYS * 24 * 60 * 60 * 1000;
// Fail strict, never open: at most this many newer releases are asked for
// their build time; if every one is young, the next older is required unasked.
const MAX_RELEASES_ASKED = 10;
// An ISO 8601 date-time with an explicit zone; anything else is not trusted.
const ISO_DATE_TIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/iu;
// Every manifest and index media type a tag can resolve to, so the registry
// never down-converts or refuses.
const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

// A pre-release marker never worth offering as an upgrade, wherever it lands
// among a tag's hyphen-separated segments.
const PRERELEASE_SEGMENT_PATTERN = /^(?:rc\d*|snapshot|beta\d*|alpha\d*)$/iu;
// A tag's version part: one or more dot-separated numbers. A single number
// with no dot (`24`, `18`) is a bare major -- a rolling tag, not a release.
const VERSION_SEGMENT_PATTERN = /^\d+(?:\.\d+)*$/u;

function escapeForRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function pinPattern(tag) {
  return new RegExp(`${escapeForRegExp(tag)}@${ORBIT_DIGEST_TOKEN_PATTERN.source}`, "u");
}

function digestOf(reference) {
  return reference.slice(reference.lastIndexOf("@") + 1);
}

/**
 * Every policy entry this tool covers: all pinned container images except the
 * Orbit base image, optionally narrowed to those whose tag contains `only`.
 */
export function sidecarEntries(policy, only) {
  return policy.containerImages.filter(
    (entry) =>
      !entry.tag.startsWith(BASE_IMAGE_TAG_PREFIX) &&
      (only === undefined || only === "" || entry.tag.includes(only)),
  );
}

/**
 * A syntactically valid digest that is deliberately not the pinned one: the
 * last eight hex characters each move one place along. Used only by --red, in
 * memory, to prove the check fires on a stale pin rather than assuming it.
 */
export function rotateDigest(digest) {
  if (!ORBIT_DIGEST_PATTERN.test(digest)) {
    throw new Error(`Cannot rotate '${digest}': it is not a sha256 digest.`);
  }
  const head = digest.slice(0, -8);
  const tail = [...digest.slice(-8)]
    .map((character) => HEX[(HEX.indexOf(character) + 1) % HEX.length])
    .join("");
  return `${head}${tail}`;
}

/** The upgrade lines each package manager prints when it simulates an upgrade. */
export function pendingUpgrades(manager, output) {
  const lines = (output ?? "").split("\n");
  if (manager === "apk") {
    return lines.filter((line) => /^\(\d+\/\d+\) Upgrading /u.test(line));
  }
  if (manager === "apt") {
    return lines.filter((line) => line.startsWith("Inst "));
  }
  return [];
}

const APK_UPGRADE = /^\(\d+\/\d+\) Upgrading (\S+) \((\S+) -> (\S+)\)\s*$/u;
const APT_UPGRADE = /^Inst (\S+) \[([^\]]+)\] \((\S+)(?: [^)]*)?\)/u;

/**
 * Split one pending-upgrade line into package, installed and available
 * version, or null when the line has a shape we do not recognise (which is
 * then never covered by an exception).
 */
export function parseUpgradeLine(manager, line) {
  const match = (manager === "apk" ? APK_UPGRADE : APT_UPGRADE).exec(line);
  return match
    ? { package: match[1], installedVersion: match[2], availableVersion: match[3] }
    : null;
}

/**
 * Split a policy tag reference (`ollama/ollama:0.33.3`, `node:24-alpine`)
 * into the repository and the tag name, on the last colon after the last
 * slash so a registry host with a port never gets mistaken for a tag.
 */
function splitTagReference(tagRef) {
  const lastSlash = tagRef.lastIndexOf("/");
  const lastColon = tagRef.lastIndexOf(":");
  if (lastColon > lastSlash) {
    return { repository: tagRef.slice(0, lastColon), tagName: tagRef.slice(lastColon + 1) };
  }
  return { repository: tagRef, tagName: "latest" };
}

/**
 * Read a tag name as a release: its version, whether that version is a bare
 * major with nothing to compare (`24`, `18-alpine`), whether it carries a
 * pre-release marker, and the variant suffix left once that marker is set
 * aside (so `4.1.0-SNAPSHOT-full` reads as variant `full`, pre-release
 * `true` -- excluded on the pre-release rule even though its variant would
 * otherwise match `4.0.0-full`). A segment of digits only, straight after the
 * version, is the image's build number, not part of the variant: `4.2.0-2-full`
 * is version 4.2.0, build 2, variant `full` (#2141).
 */
function parseVersionTag(tagName) {
  const segments = tagName.split("-");
  const versionSegment = segments[0];
  if (!VERSION_SEGMENT_PATTERN.test(versionSegment)) {
    return {
      valid: false,
      rolling: false,
      prerelease: false,
      variant: null,
      versionParts: [],
      build: null,
    };
  }
  const versionParts = versionSegment.split(".").map(Number);
  const build = /^\d+$/u.test(segments[1] ?? "") ? Number(segments[1]) : null;
  const rest = segments.slice(build === null ? 1 : 2);
  const prerelease = rest.some((segment) => PRERELEASE_SEGMENT_PATTERN.test(segment));
  const variantSegments = rest.filter((segment) => !PRERELEASE_SEGMENT_PATTERN.test(segment));
  return {
    valid: true,
    rolling: versionParts.length < 2,
    prerelease,
    variant: variantSegments.length > 0 ? variantSegments.join("-") : null,
    versionParts,
    build,
  };
}

/**
 * Order two releases of one variant for a given pin. The version decides
 * first. Within one version, a pin that names a build number follows the
 * numbers, a missing one counting as 0. A pin that names none prefers the tag
 * without a number, and never sees a numbered tag of its own version as newer:
 * the tag axis already reports that its tag moved (#2141).
 */
function compareReleases(a, b, pinned) {
  const byVersion = compareVersionParts(a.versionParts, b.versionParts);
  if (byVersion !== 0) return byVersion;
  if (pinned.build === null && (a.build === null) !== (b.build === null)) {
    return a.build === null ? 1 : -1;
  }
  return (a.build ?? 0) - (b.build ?? 0);
}

/** Compare two dot-separated version part arrays numerically, component by component. */
function compareVersionParts(a, b) {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** One less than a version, for --red to fabricate a pin it knows is old. `null` if it cannot go lower. */
function decrementVersionParts(versionParts) {
  const decremented = [...versionParts];
  for (let index = decremented.length - 1; index >= 0; index -= 1) {
    if (decremented[index] > 0) {
      decremented[index] -= 1;
      return decremented;
    }
  }
  return null;
}

// --- The real registry and container calls -----------------------------------

/**
 * Resolve a tag's current identity. `.digest` on the manifest is the index
 * digest; the `.manifests[]` entries carry the per-platform digests. A
 * single-architecture image has no `manifests` at all, and there is then no
 * platform manifest to compare the pin against.
 */
export function dockerResolveTag(tag) {
  const result = spawnSync(
    "docker",
    ["buildx", "imagetools", "inspect", tag, "--format", "{{json .Manifest}}"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: RESOLVE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    },
  );
  if (result.error) {
    throw new Error(`docker could not be run: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `docker buildx imagetools inspect ${tag} failed: ${(result.stderr || "").trim()}`,
    );
  }
  let manifest;
  try {
    manifest = JSON.parse(result.stdout);
  } catch {
    throw new Error(`docker returned a manifest for ${tag} that is not JSON.`);
  }
  const manifests = Array.isArray(manifest?.manifests) ? manifest.manifests : [];
  if (manifests.length === 0) {
    return { indexDigest: null, platformDigest: null };
  }
  const platform = manifests.find(
    (entry) =>
      entry?.platform?.os === "linux" && entry?.platform?.architecture === "amd64",
  );
  return {
    indexDigest: typeof manifest.digest === "string" ? manifest.digest : null,
    platformDigest: platform?.digest ?? null,
  };
}

/**
 * Ask the pinned image itself whether its distribution has published fixes it
 * does not carry. Runs as uid 0 because both package managers need to write a
 * cache; nothing is committed back, the container is removed either way.
 */
export function dockerSimulatePackages(reference) {
  const script = [
    'if command -v apk >/dev/null 2>&1; then',
    '  echo "__ORBIT_MANAGER__ apk"',
    '  apk update >/dev/null 2>&1 || exit 3',
    '  apk upgrade --simulate 2>&1',
    'elif command -v apt-get >/dev/null 2>&1; then',
    '  echo "__ORBIT_MANAGER__ apt"',
    '  apt-get update -qq >/dev/null 2>&1 || exit 3',
    '  apt-get -s upgrade 2>&1',
    'else',
    '  echo "__ORBIT_MANAGER__ none"',
    'fi',
  ].join("\n");
  const result = spawnSync(
    "docker",
    ["run", "--rm", "--user", "0", "--entrypoint", "sh", reference, "-c", script],
    {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: SIMULATE_TIMEOUT_MS,
      killSignal: "SIGKILL",
    },
  );
  if (result.error) {
    throw new Error(`docker could not be run: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(
      `could not query packages inside ${reference}: ${(result.stderr || result.stdout || "").trim()}`,
    );
  }
  const lines = (result.stdout ?? "").split("\n");
  const markerIndex = lines.findIndex((line) => line.startsWith("__ORBIT_MANAGER__ "));
  if (markerIndex === -1) {
    throw new Error(`${reference} did not report which package manager it has.`);
  }
  return {
    manager: lines[markerIndex].slice("__ORBIT_MANAGER__ ".length).trim(),
    output: lines.slice(markerIndex + 1).join("\n"),
  };
}

/** Where a repository's tags live, and the anonymous token scope to read them. */
function registryForRepository(repository) {
  if (repository.startsWith("ghcr.io/")) {
    const repoPath = repository.slice("ghcr.io/".length);
    return {
      repoPath,
      registryHost: "https://ghcr.io",
      tokenUrl: `https://ghcr.io/token?service=ghcr.io&scope=repository:${repoPath}:pull`,
    };
  }
  // Docker Hub's official images (`node`, `postgres`) live under `library/`;
  // an org-owned repository (`ollama/ollama`, `apache/tika`) already has its
  // own namespace.
  const repoPath = repository.includes("/") ? repository : `library/${repository}`;
  return {
    repoPath,
    registryHost: "https://registry-1.docker.io",
    tokenUrl: `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repoPath}:pull`,
  };
}

function nextTagsPageUrl(linkHeader, registryHost) {
  if (!linkHeader) return null;
  const match = /<([^>]+)>;\s*rel="next"/u.exec(linkHeader);
  if (!match) return null;
  return match[1].startsWith("http") ? match[1] : `${registryHost}${match[1]}`;
}

/**
 * Every tag a repository currently publishes. The docker CLI can resolve a
 * tag it is already given but cannot list what exists, so this goes straight
 * to the registry v2 HTTP API with an anonymous bearer token -- every image
 * this tool pins is public, so no credential is needed to read its tag list.
 * Works against Docker Hub and GHCR.
 */
async function anonymousRegistryToken(repository, tokenUrl) {
  const tokenBody = await fetchJson(tokenUrl, undefined, `${repository} anonymous token request`, {
    timeoutMs: REGISTRY_FETCH_TIMEOUT_MS,
    onResponse: (response) => {
      if (!response.ok) {
        throw new Error(
          `could not get an anonymous token for ${repository}: HTTP ${response.status}`,
        );
      }
    },
  });
  const token = tokenBody.token ?? tokenBody.access_token;
  if (!token) {
    throw new Error(`registry did not return an anonymous token for ${repository}`);
  }
  return token;
}

export async function dockerListTags(repository) {
  const { repoPath, registryHost, tokenUrl } = registryForRepository(repository);
  const token = await anonymousRegistryToken(repository, tokenUrl);

  const tags = [];
  let url = `${registryHost}/v2/${repoPath}/tags/list?n=100`;
  let pages = 0;
  while (url && pages < MAX_TAG_LIST_PAGES) {
    let link = null;
    const body = await fetchJson(url, { Authorization: `Bearer ${token}` }, `${repository} tag list request`, {
      timeoutMs: REGISTRY_FETCH_TIMEOUT_MS,
      onResponse: (response) => {
        if (!response.ok) {
          throw new Error(`${repository} tag list request failed: HTTP ${response.status}`);
        }
        link = response.headers.get("link");
      },
    });
    if (Array.isArray(body.tags)) tags.push(...body.tags);
    url = nextTagsPageUrl(link, registryHost);
    pages += 1;
  }
  return tags;
}

/**
 * When a tag's image was built: the `created` field of its linux/amd64 image
 * config, read through the registry v2 HTTP API with an anonymous token (tag
 * manifest or index -> linux/amd64 manifest -> config blob). A
 * single-architecture image (a plain manifest) is read directly. Any HTTP or
 * network failure throws; a config with no `created` returns "", which the
 * caller does not trust.
 */
export async function dockerTagPublishedAt(repository, tag) {
  const { repoPath, registryHost, tokenUrl } = registryForRepository(repository);
  const token = await anonymousRegistryToken(repository, tokenUrl);
  const getJson = (path, what) =>
    fetchJson(
      `${registryHost}/v2/${repoPath}/${path}`,
      { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
      `${repository}:${tag} ${what} request`,
      {
        timeoutMs: REGISTRY_FETCH_TIMEOUT_MS,
        onResponse: (response) => {
          if (!response.ok) {
            throw new Error(`${repository}:${tag} ${what} request failed: HTTP ${response.status}`);
          }
        },
      },
    );

  let manifest = await getJson(`manifests/${encodeURIComponent(tag)}`, "manifest");
  if (Array.isArray(manifest?.manifests)) {
    const platform = manifest.manifests.find(
      (entry) =>
        entry?.platform?.os === "linux" && entry?.platform?.architecture === "amd64",
    );
    if (typeof platform?.digest !== "string") {
      throw new Error(`${repository}:${tag} has no linux/amd64 image in its index`);
    }
    manifest = await getJson(`manifests/${platform.digest}`, "linux/amd64 manifest");
  }
  const configDigest = manifest?.config?.digest;
  if (typeof configDigest !== "string") {
    throw new Error(`${repository}:${tag} has a manifest with no image config`);
  }
  const config = await getJson(`blobs/${configDigest}`, "image config");
  return typeof config?.created === "string" ? config.created : "";
}

// --- Axis 0: drift between the two places a pin lives ------------------------

function checkDrift(entry, repoDir) {
  const pattern = pinPattern(entry.tag);
  const files = entry.locations.map((location) => {
    let content;
    try {
      content = readFileSync(join(repoDir, location), "utf8");
    } catch {
      return { path: location, status: "missing-file", found: null };
    }
    if (content.includes(entry.reference)) {
      return { path: location, status: "aligned", found: entry.reference };
    }
    const match = pattern.exec(content);
    if (match) {
      return { path: location, status: "different-digest", found: match[0] };
    }
    return { path: location, status: "no-pin", found: null };
  });
  const drifted = files.filter((file) => file.status !== "aligned");
  return {
    status: drifted.length === 0 ? "aligned" : "drifted",
    files,
    summary:
      drifted.length === 0
        ? `every location holds ${entry.reference}`
        : `${drifted.length} of ${files.length} location(s) do not hold the pin the policy records`,
  };
}

// --- Axis 1: has the tag moved on? -------------------------------------------

async function checkTag(entry, resolveTag, tagPublishedAt, now) {
  const pinnedDigest = digestOf(entry.reference);
  let resolution;
  try {
    resolution = await resolveTag(entry.tag);
  } catch (error) {
    return {
      status: "unreachable",
      pinnedDigest,
      pinnedIndexDigest: entry.indexDigest,
      currentDigest: null,
      currentIndexDigest: null,
      summary: `could not resolve ${entry.tag} from its registry: ${
        error instanceof Error ? error.message : "unknown failure"
      }`,
    };
  }
  const currentDigest = resolution?.platformDigest ?? null;
  const currentIndexDigest = resolution?.indexDigest ?? null;
  const shared = {
    pinnedDigest,
    pinnedIndexDigest: entry.indexDigest,
    currentDigest,
    currentIndexDigest,
  };
  if (currentDigest === null) {
    // A single-architecture image publishes no index, so there is no
    // linux/amd64 entry to compare the pin against, as the base image check
    // also reports rather than guessing.
    return {
      ...shared,
      status: "no-platform-entry",
      summary: `${entry.tag} has no linux/amd64 entry to compare; the moved-tag check is skipped`,
    };
  }
  if (pinnedDigest === currentIndexDigest && pinnedDigest !== currentDigest) {
    // The pin names the multi-platform index, not the linux/amd64 manifest
    // inside it (#1551). The policy contract is the manifest: an index pin
    // makes every later `sync` record the index as if it held the pin.
    return {
      ...shared,
      status: "index-pin",
      summary: `the pin for ${entry.tag} names the index: it is a multi-platform index digest, not the linux/amd64 manifest`,
    };
  }
  const manifestMoved = currentDigest !== pinnedDigest;
  const indexMoved = currentIndexDigest !== null && currentIndexDigest !== entry.indexDigest;
  if (!manifestMoved && !indexMoved) {
    return {
      ...shared,
      status: "current",
      summary: `the pinned digest is still the current linux/amd64 manifest of ${entry.tag}`,
    };
  }
  if (!manifestMoved) {
    return {
      ...shared,
      status: "moved",
      summary: `${entry.tag} still resolves to the pinned manifest, but its index digest moved`,
    };
  }
  // The minimum release age (#2120), as axis 3 applies it (#1997): a manifest
  // built less than MINIMUM_RELEASE_AGE_DAYS ago is not required yet.
  const { repository, tagName } = splitTagReference(entry.tag);
  let builtAt;
  try {
    builtAt = await tagPublishedAt(repository, tagName);
  } catch (error) {
    return {
      ...shared,
      status: "unreachable",
      summary: `could not read when the current ${entry.tag} manifest was built from its registry: ${
        error instanceof Error ? error.message : "unknown failure"
      }`,
    };
  }
  const nowMs = now.getTime();
  const builtMs =
    typeof builtAt === "string" && ISO_DATE_TIME_PATTERN.test(builtAt)
      ? Date.parse(builtAt)
      : Number.NaN;
  // A missing, unparsable or future time counts as old enough: fail strict.
  if (Number.isFinite(builtMs) && builtMs <= nowMs && nowMs - builtMs < MINIMUM_RELEASE_AGE_MS) {
    const requiredFrom = new Date(builtMs + MINIMUM_RELEASE_AGE_MS);
    return {
      ...shared,
      status: "cooling",
      requiredFrom: requiredFrom.toISOString(),
      summary: `${entry.tag} now resolves to ${currentDigest}, built less than ${MINIMUM_RELEASE_AGE_DAYS} days ago; it is not required until ${minuteOf(requiredFrom)}`,
    };
  }
  return {
    ...shared,
    status: "moved",
    summary: `${entry.tag} now resolves to a different linux/amd64 manifest`,
  };
}

// --- Axis 2: are the pinned image's own packages behind? ---------------------

async function checkPackages(entry, simulatePackages, exceptions = []) {
  let simulation;
  try {
    simulation = await simulatePackages(entry.reference);
  } catch (error) {
    return {
      status: "unreachable",
      manager: null,
      pending: [],
      summary: `could not query packages inside ${entry.reference}: ${
        error instanceof Error ? error.message : "unknown failure"
      }`,
    };
  }
  const manager = simulation?.manager ?? "none";
  if (manager !== "apk" && manager !== "apt") {
    return {
      status: "no-package-manager",
      manager: null,
      pending: [],
      summary: `${entry.tag} has neither apk nor apt-get, so its packages cannot be checked this way`,
    };
  }
  const pending = pendingUpgrades(manager, simulation.output);
  if (pending.length === 0) {
    return {
      status: "current",
      manager,
      pending,
      covered: [],
      unused: exceptions
        .filter((exception) => exception.kind === "stale-package" && exception.image === entry.tag)
        .map((exception) => ({
          package: exception.package,
          installedVersion: exception.installedVersion,
          availableVersion: exception.availableVersion,
          expiresOn: exception.expiresOn,
          trackingIssue: exception.trackingIssue,
        })),
      summary: `packages are current for the release ${entry.tag} was built from`,
    };
  }
  const own = exceptions.filter(
    (exception) => exception.kind === "stale-package" && exception.image === entry.tag,
  );
  const used = new Set();
  const covered = [];
  const uncovered = [];
  for (const line of pending) {
    const parsed = parseUpgradeLine(manager, line);
    const match = parsed
      ? own.find(
          (exception) =>
            exception.package === parsed.package &&
            exception.installedVersion === parsed.installedVersion &&
            exception.availableVersion === parsed.availableVersion,
        )
      : undefined;
    if (match) {
      used.add(match);
      covered.push({
        line,
        package: match.package,
        installedVersion: match.installedVersion,
        availableVersion: match.availableVersion,
        expiresOn: match.expiresOn,
        trackingIssue: match.trackingIssue,
      });
    } else {
      uncovered.push(line);
    }
  }
  const unused = own
    .filter((exception) => !used.has(exception))
    .map((exception) => ({
      package: exception.package,
      installedVersion: exception.installedVersion,
      availableVersion: exception.availableVersion,
      expiresOn: exception.expiresOn,
      trackingIssue: exception.trackingIssue,
    }));
  if (uncovered.length === 0) {
    return {
      status: "excepted",
      manager,
      pending: [],
      covered,
      unused,
      summary: `${covered.length} package upgrade(s) are available inside the pinned image, all covered by named expiring exceptions`,
    };
  }
  return {
    status: "stale",
    manager,
    pending: uncovered,
    covered,
    unused,
    summary: `${uncovered.length} package upgrade(s) are available inside the pinned image and not covered by an exception`,
  };
}

// --- Axis 3: has upstream published a newer release? -------------------------

/**
 * Ask whether upstream has shipped a release beyond the one we pinned from --
 * a question the digest axis cannot answer, because a digest pin only checks
 * whether the tag we already named still resolves where we left it. A
 * rolling tag with no version (`node:24-alpine`) has nothing to compare, so
 * it is reported `rolling`, not `current` -- "nothing found to be newer" and
 * "there was nothing to compare" are different findings with different
 * remedies (none, versus none needed).
 */
async function checkRelease(entry, listTags, tagPublishedAt, now) {
  const { repository, tagName } = splitTagReference(entry.tag);
  const pinned = parseVersionTag(tagName);
  if (!pinned.valid) {
    return {
      status: "not-versioned",
      pinnedVersion: null,
      latestVersion: null,
      latestTag: null,
      summary: `${entry.tag} does not carry a version this axis can read, so the upstream-release check does not apply`,
    };
  }
  if (pinned.rolling) {
    return {
      status: "rolling",
      pinnedVersion: pinned.versionParts.join("."),
      latestVersion: null,
      latestTag: null,
      summary: `${entry.tag} is a rolling tag with no version to compare against, so the upstream-release check does not apply`,
    };
  }
  const pinnedVersion = pinned.versionParts.join(".");
  let tags;
  try {
    tags = await listTags(repository);
  } catch (error) {
    return {
      status: "unreachable",
      pinnedVersion,
      latestVersion: null,
      latestTag: null,
      summary: `could not list ${repository}'s tags from its registry: ${
        error instanceof Error ? error.message : "unknown failure"
      }`,
    };
  }
  let latest = null;
  const newer = [];
  for (const candidateTag of tags) {
    const candidate = parseVersionTag(candidateTag);
    // Never a rolling tag, never a pre-release, and only ever the same
    // variant as the pin -- a `-full` pin compares only against other
    // `-full` tags, never a bare release or a `-rocm`/`-slim` build.
    if (!candidate.valid || candidate.rolling || candidate.prerelease) continue;
    if (candidate.variant !== pinned.variant) continue;
    const release = {
      versionParts: candidate.versionParts,
      build: candidate.build,
      tag: candidateTag,
    };
    if (!latest || compareReleases(release, latest, pinned) > 0) {
      latest = release;
    }
    if (compareReleases(release, pinned, pinned) > 0) {
      newer.push(release);
    }
  }
  if (newer.length === 0) {
    return {
      status: "current",
      pinnedVersion,
      latestVersion: latest ? latest.versionParts.join(".") : pinnedVersion,
      latestTag: latest ? latest.tag : null,
      summary: `${repository} has not published a stable release newer than the pinned ${tagName}`,
    };
  }

  // The minimum release age (#1997): newest first, the first release built at
  // least MINIMUM_RELEASE_AGE_DAYS ago is the required one.
  newer.sort((a, b) => compareReleases(b, a, pinned));
  const nowMs = now.getTime();
  let cooling = null;
  let required = null;
  let reason = null;
  for (const [index, release] of newer.entries()) {
    if (index >= MAX_RELEASES_ASKED) {
      required = release;
      reason = "capped";
      break;
    }
    let builtAt;
    try {
      builtAt = await tagPublishedAt(repository, release.tag);
    } catch (error) {
      return {
        status: "unreachable",
        pinnedVersion,
        latestVersion: null,
        latestTag: null,
        summary: `could not read when ${repository}:${release.tag} was built from its registry: ${
          error instanceof Error ? error.message : "unknown failure"
        }`,
      };
    }
    const builtMs =
      typeof builtAt === "string" && ISO_DATE_TIME_PATTERN.test(builtAt)
        ? Date.parse(builtAt)
        : Number.NaN;
    if (!Number.isFinite(builtMs) || builtMs > nowMs) {
      required = release;
      reason = "untrusted";
      break;
    }
    if (nowMs - builtMs >= MINIMUM_RELEASE_AGE_MS) {
      required = release;
      break;
    }
    cooling ??= { ...release, requiredFrom: new Date(builtMs + MINIMUM_RELEASE_AGE_MS) };
  }

  const coolingFields = {
    coolingVersion: cooling ? cooling.versionParts.join(".") : null,
    coolingTag: cooling ? cooling.tag : null,
    requiredFrom: cooling ? cooling.requiredFrom.toISOString() : null,
  };
  const age = `${MINIMUM_RELEASE_AGE_DAYS} days`;
  const youngNote = cooling
    ? `${cooling.tag} was published less than ${age} ago and is not yet required (required from ${minuteOf(cooling.requiredFrom)})`
    : null;
  if (!required) {
    return {
      status: "cooling",
      pinnedVersion,
      latestVersion: pinnedVersion,
      latestTag: tagName,
      ...coolingFields,
      summary: `${repository} published ${cooling.tag} less than ${age} ago; it is not required until ${minuteOf(cooling.requiredFrom)}; the pin ${tagName} is the newest release at least ${age} old`,
    };
  }
  const notes = [];
  if (reason === "untrusted") {
    notes.push(`its build time could not be trusted, so it is treated as old enough`);
  }
  if (reason === "capped") {
    notes.push(
      `the ${MAX_RELEASES_ASKED} newer releases above it are all under ${age} old, so it is required without asking its age`,
    );
  }
  if (youngNote) notes.push(youngNote);
  return {
    status: "behind",
    pinnedVersion,
    latestVersion: required.versionParts.join("."),
    latestTag: required.tag,
    ...coolingFields,
    summary: `${repository} has published ${required.tag}, newer than the pinned ${tagName}${
      notes.length > 0 ? `; ${notes.join("; ")}` : ""
    }`,
  };
}

/** An ISO 8601 time to the minute, e.g. `2026-11-30T21:00Z`. */
function minuteOf(date) {
  return `${date.toISOString().slice(0, 16)}Z`;
}

// --- The check ---------------------------------------------------------------

const BEHIND_STATUSES = new Set(["drifted", "moved", "index-pin", "stale", "behind"]);
const BLIND_STATUSES = new Set(["unreachable", "no-package-manager"]);
// `cooling` is in neither set on purpose: a newer release younger than the
// minimum release age is not required yet, so the run exits as if current.

const SKIPPED_TAG_AXIS = {
  status: "skipped",
  pinnedDigest: null,
  pinnedIndexDigest: null,
  currentDigest: null,
  currentIndexDigest: null,
  summary: "not checked (offline)",
};
const SKIPPED_PACKAGE_AXIS = {
  status: "skipped",
  manager: null,
  pending: [],
  summary: "not checked (pass --packages, which pulls every image)",
};
const SKIPPED_RELEASE_AXIS = {
  status: "skipped",
  pinnedVersion: null,
  latestVersion: null,
  latestTag: null,
  summary: "not checked (offline)",
};

/**
 * Run the axes over every covered entry. `resolveTag`, `simulatePackages`,
 * `listTags`, `tagPublishedAt` and `now` are injectable so the unit tests can
 * run every axis without docker, a real registry or the real clock.
 */
export async function checkPins({
  policy,
  repoDir = REPO_DIR,
  resolveTag = dockerResolveTag,
  simulatePackages = dockerSimulatePackages,
  listTags = dockerListTags,
  tagPublishedAt = dockerTagPublishedAt,
  now = new Date(),
  packages = false,
  offline = false,
  drift = true,
  only,
  today = new Date().toISOString().slice(0, 10),
}) {
  const images = [];
  for (const entry of sidecarEntries(policy, only)) {
    const axes = {
      drift: drift
        ? checkDrift(entry, repoDir)
        : { status: "skipped", files: [], summary: "not checked" },
      tag: offline ? SKIPPED_TAG_AXIS : await checkTag(entry, resolveTag, tagPublishedAt, now),
      release: offline
        ? SKIPPED_RELEASE_AXIS
        : await checkRelease(entry, listTags, tagPublishedAt, now),
      packages:
        offline || !packages
          ? SKIPPED_PACKAGE_AXIS
          : await checkPackages(entry, simulatePackages, policy.exceptions ?? []),
    };
    images.push({
      name: entry.name,
      tag: entry.tag,
      reference: entry.reference,
      indexDigest: entry.indexDigest,
      locations: entry.locations,
      axes,
    });
  }
  const statuses = images.flatMap((image) => Object.values(image.axes).map((a) => a.status));
  const behind = statuses.some((status) => BEHIND_STATUSES.has(status));
  const blind = statuses.some((status) => BLIND_STATUSES.has(status));
  return {
    generatedOn: today,
    offline,
    packagesChecked: packages && !offline,
    images,
    behind,
    blind,
    // A check that cannot see is not a pass, so "could not look" is exit 2
    // rather than exit 0. Something actually being behind outranks it: the
    // report is still worth acting on.
    exitCode: behind ? 1 : blind ? 2 : 0,
  };
}

/**
 * Exit code under `--warn-package-updates` (#1996) when the only reason the
 * check would exit 1 is a package update, with no named exception, inside a
 * pinned tag that has not moved. Without the flag that case is still exit 1,
 * so the scheduled freshness job keeps failing and filing its issue.
 */
export const EXIT_ONLY_PACKAGE_UPDATES = 3;

/** Prefix of the one machine-readable stdout line that carries the findings behind exit 3. */
export const PACKAGE_UPDATE_MARKER = "sidecar-pins-package-updates: ";

/**
 * The statuses each axis may hold beside an unexcepted package update for the
 * run to count as "only package updates" (#1996). An allow-list: a status not
 * listed here, including one added later or one that means "not checked"
 * (`no-platform-entry`, `skipped`), is never read as a pass. The tag axis must
 * be `current`: the tag was resolved and still matches its pin.
 */
const WARNABLE_AXIS_STATUSES = {
  drift: new Set(["aligned"]),
  tag: new Set(["current", "cooling"]),
  release: new Set(["current", "cooling", "rolling", "not-versioned"]),
  packages: new Set(["current", "excepted", "stale"]),
};

/**
 * The unexcepted package updates in `result`, when nothing else is wrong:
 * every axis holds a status from WARNABLE_AXIS_STATUSES (so a checked,
 * unmoved tag, aligned files and no newer required release), nothing is
 * blind, and every pending upgrade line parses into a package and two
 * versions. Anything else returns null, so a caller can never read another
 * failure as a warning.
 */
export function onlyPackageUpdates(result) {
  if (!result.behind || result.blind) {
    return null;
  }
  const updates = [];
  for (const image of result.images) {
    for (const [axisName, allowed] of Object.entries(WARNABLE_AXIS_STATUSES)) {
      if (!allowed.has(image.axes[axisName]?.status)) {
        return null;
      }
    }
    const axis = image.axes.packages;
    if (axis.status !== "stale") {
      continue;
    }
    for (const line of axis.pending) {
      const parsed = parseUpgradeLine(axis.manager, line);
      if (!parsed) {
        return null;
      }
      updates.push({ image: image.tag, ...parsed });
    }
  }
  return updates.length > 0 ? updates : null;
}

const DRIFT_FILE_WORDING = {
  aligned: "holds the pinned reference",
  "different-digest": "pins a different digest",
  "no-pin": "does not pin this tag at all",
  "missing-file": "could not be read",
};

/** The human-readable report: printed, and written to --report for an issue body. */
export function renderReport(result) {
  const lines = [];
  lines.push("# Sidecar pin freshness");
  lines.push("");
  lines.push(
    `Checked ${result.images.length} pinned image(s) on ${result.generatedOn}. The Orbit base image is not included: its digest comes from its own build pipeline (#708).`,
  );
  lines.push("");
  if (result.images.length === 0) {
    lines.push("No pinned image matched.");
    lines.push("");
    return `${lines.join("\n")}\n`;
  }
  for (const image of result.images) {
    lines.push(`## ${image.tag}`);
    lines.push("");
    lines.push(`${image.name}. Pinned to \`${image.reference}\`.`);
    lines.push("");

    lines.push(`- **Pin locations**: ${image.axes.drift.summary}`);
    for (const file of image.axes.drift.files) {
      if (file.status === "aligned") continue;
      lines.push(
        `  - \`${file.path}\` ${DRIFT_FILE_WORDING[file.status]}${
          file.found ? `: \`${file.found}\`` : ""
        }`,
      );
    }
    if (image.axes.drift.status === "drifted") {
      lines.push(
        "  - Remedy: run `node scripts/sidecar-pins.mjs sync` so the policy and the files agree again, review the diff, and commit it.",
      );
    }

    lines.push(`- **Upstream tag**: ${image.axes.tag.summary}`);
    if (image.axes.tag.status === "moved") {
      lines.push(`  - pinned manifest: \`${image.axes.tag.pinnedDigest}\``);
      lines.push(`  - current manifest: \`${image.axes.tag.currentDigest}\``);
      lines.push(`  - pinned index: \`${image.axes.tag.pinnedIndexDigest}\``);
      lines.push(`  - current index: \`${image.axes.tag.currentIndexDigest}\``);
      lines.push(
        "  - Remedy: adopt the new digest in the file, then run `node scripts/sidecar-pins.mjs sync` to re-pin both places.",
      );
    }

    if (image.axes.tag.status === "cooling") {
      lines.push(`  - pinned manifest: \`${image.axes.tag.pinnedDigest}\``);
      lines.push(`  - new manifest: \`${image.axes.tag.currentDigest}\``);
      lines.push(`  - required from: \`${image.axes.tag.requiredFrom}\``);
    }

    if (image.axes.tag.status === "index-pin") {
      lines.push(`  - pinned digest: \`${image.axes.tag.pinnedDigest}\` (the index)`);
      lines.push(`  - linux/amd64 manifest: \`${image.axes.tag.currentDigest}\``);
      lines.push(
        "  - Remedy: pin the linux/amd64 manifest digest instead of the index digest in every location, then run `node scripts/sidecar-pins.mjs sync`.",
      );
    }

    lines.push(`- **Upstream release**: ${image.axes.release.summary}`);
    const release = image.axes.release;
    if (release.status === "behind") {
      lines.push(`  - pinned release: \`${release.pinnedVersion}\``);
      lines.push(
        `  - required release: \`${release.latestVersion}\` (\`${release.latestTag}\`), the newest at least ${MINIMUM_RELEASE_AGE_DAYS} days old`,
      );
      const younger = release.coolingTag
        ? ` Do not take \`${release.coolingTag}\`: it is newer but not yet required (required from \`${release.requiredFrom}\`).`
        : "";
      lines.push(
        `  - Remedy: bump the tag to \`${release.latestTag}\`, resolve its digest, and run \`node scripts/sidecar-pins.mjs sync\` to pin both places.${younger}`,
      );
    }
    if (release.status === "cooling") {
      lines.push(`  - pinned release: \`${release.pinnedVersion}\``);
      lines.push(
        `  - cooling release: \`${release.coolingVersion}\` (\`${release.coolingTag}\`), not required until \`${release.requiredFrom}\``,
      );
    }

    lines.push(`- **Packages inside the pin**: ${image.axes.packages.summary}`);
    for (const covered of image.axes.packages.covered ?? []) {
      lines.push(
        `  - covered: ${covered.package} (${covered.installedVersion} -> ${covered.availableVersion}), exception expires ${covered.expiresOn}, tracking issue #${covered.trackingIssue}`,
      );
    }
    for (const pending of image.axes.packages.pending) {
      lines.push(`  - ${pending}`);
    }
    for (const unused of image.axes.packages.unused ?? []) {
      lines.push(
        `  - note: unused exception for ${unused.package} (${unused.installedVersion} -> ${unused.availableVersion}), tracking issue #${unused.trackingIssue}; it matches no pending upgrade and can be removed`,
      );
    }
    if (image.axes.packages.status === "stale") {
      lines.push(
        "  - Remedy: none here. The tag has not moved, so there is nothing to re-pin to. Wait for upstream to rebuild, or record one named, expiring entry per upgrade in the policy's `exceptions[]`: `kind: \"stale-package\"` with `image`, `package`, `installedVersion`, `availableVersion`, `owner`, `rationale`, `expiresOn` and `trackingIssue` (#740, #1950). A newer available version needs a new entry.",
      );
    }
    lines.push("");
  }
  lines.push("---");
  lines.push("");
  lines.push(
    result.behind
      ? "At least one pin is behind. See the remedy under each image above."
      : result.blind
        ? "Nothing was found to be behind, but at least one image could not be checked, which is not the same as a pass."
        : result.offline
          ? "Every pin matches the policy. The upstream tag, the newest upstream release and the packages inside each pin were not checked: this was an offline run."
          : result.packagesChecked
            ? "Every checked pin is in step with its upstream tag, the newest release upstream has published, and its own packages."
            : "Every checked pin matches the policy, is still the current manifest of its tag, and is not behind the newest release upstream has published. The packages inside each pin were not checked.",
  );
  if (
    !result.behind &&
    result.images.some(
      (image) => image.axes.release.status === "cooling" || image.axes.tag.status === "cooling",
    )
  ) {
    lines.push("");
    lines.push(
      `A release or rebuild published less than ${MINIMUM_RELEASE_AGE_DAYS} days ago is not required yet (#1997, #2120); see "cooling" above for when it will be.`,
    );
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

// --- sync --------------------------------------------------------------------

function readPolicy(policyPath) {
  try {
    return JSON.parse(readFileSync(policyPath, "utf8"));
  } catch {
    throw new Error(`Supply-chain policy at ${policyPath} is missing or invalid JSON.`);
  }
}

/**
 * Bring the policy back into step with the files. After a Dependabot bump the
 * file is the source of truth -- Dependabot rewrote it and cannot touch the
 * policy -- so the pin in the first location wins, its index digest is
 * re-resolved from the registry, and every other location is rewritten to match.
 */
export async function syncPins({
  policyPath,
  repoDir = REPO_DIR,
  resolveTag = dockerResolveTag,
  only,
  today = new Date().toISOString().slice(0, 10),
}) {
  const policy = readPolicy(policyPath);
  const changes = [];
  const skipped = [];
  for (const entry of sidecarEntries(policy, only)) {
    const pattern = pinPattern(entry.tag);
    const sourceLocation = entry.locations[0];
    const sourcePath = join(repoDir, sourceLocation);
    let sourceContent;
    try {
      sourceContent = readFileSync(sourcePath, "utf8");
    } catch {
      throw new Error(`${sourceLocation} could not be read, so ${entry.tag} cannot be synced.`);
    }
    const match = pattern.exec(sourceContent);
    if (!match) {
      throw new Error(
        `${sourceLocation} holds no digest pin for ${entry.tag}; sync cannot guess one.`,
      );
    }
    const reference = match[0];
    const resolution = await resolveTag(entry.tag);
    const indexDigest = resolution?.indexDigest ?? entry.indexDigest;

    // #1551: record the tag's current index only when the pin is its
    // linux/amd64 child. Otherwise the policy would claim an index that does
    // not hold the pinned image. Leave the entry (and the other files) alone.
    // A tag that cannot be resolved, or whose index has no linux/amd64 entry,
    // gives nothing to check the pin against, so it is skipped too: syncing it
    // would stamp a record nobody verified.
    const pinDigest = digestOf(reference);
    const platformDigest = resolution?.platformDigest ?? null;
    if (platformDigest === null) {
      skipped.push({
        tag: entry.tag,
        reason: resolution
          ? `the tag's current index has no linux/amd64 image to check the pin against`
          : `the tag could not be resolved, so the pin cannot be checked`,
      });
      continue;
    }
    if (pinDigest !== platformDigest) {
      skipped.push({
        tag: entry.tag,
        reason: `the pinned manifest is not in the tag's current index; move the pin first, then sync`,
      });
      continue;
    }

    const rewritten = [];
    for (const location of entry.locations.slice(1)) {
      const path = join(repoDir, location);
      let content;
      try {
        content = readFileSync(path, "utf8");
      } catch {
        throw new Error(`${location} could not be read, so ${entry.tag} cannot be synced.`);
      }
      if (!pattern.test(content)) {
        throw new Error(
          `${location} holds no digest pin for ${entry.tag}; sync cannot guess one.`,
        );
      }
      const updated = content.replace(new RegExp(pattern.source, "gu"), reference);
      if (updated !== content) {
        writeFileSync(path, updated, "utf8");
        rewritten.push(location);
      }
    }

    const policyChanged =
      entry.reference !== reference || entry.indexDigest !== indexDigest;
    if (!policyChanged && rewritten.length === 0) continue;

    changes.push({
      tag: entry.tag,
      previousReference: entry.reference,
      reference,
      previousIndexDigest: entry.indexDigest,
      indexDigest,
      sourceLocation,
      rewritten,
    });
    entry.reference = reference;
    entry.indexDigest = indexDigest;
    entry.resolvedOn = today;
  }
  if (changes.length > 0) {
    // 2-space and a trailing newline, which is byte-for-byte how the policy
    // file is already written; only the changed fields move.
    writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, "utf8");
  }
  return { changes, skipped };
}

// --- CLI ---------------------------------------------------------------------

const VALUE_FLAGS = new Set(["policy", "only", "report"]);
const BOOLEAN_FLAGS = new Set(["packages", "offline", "red", "warn-package-updates"]);

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (command !== "check" && command !== "sync") {
    throw new Error("Sidecar pins command must be check or sync.");
  }
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (!flag?.startsWith("--")) {
      throw new Error(`Unexpected argument '${flag}'; options are --name value pairs.`);
    }
    const name = flag.slice(2);
    if (BOOLEAN_FLAGS.has(name)) {
      options[name] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new Error(`Unknown option '${flag}'.`);
    }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Option '${flag}' needs a value.`);
    }
    options[name] = value;
    index += 1;
  }
  return { command, options };
}

/** Axis 1's half of --red: fabricate a stale digest and insist the check calls it moved. */
async function runTagRedCheck({ policy, repoDir, resolveTag, entry, today, write }) {
  const staleDigest = rotateDigest(digestOf(entry.reference));
  write(
    `sidecar pins: self-test. Pretending ${entry.tag} is pinned to ${staleDigest}, which it is not, and asking the check whether the tag has moved. The minimum release age rule is switched off for this self-test: a changed manifest counts as old enough. Nothing is written.\n`,
  );
  const result = await checkPins({
    policy: {
      ...policy,
      containerImages: [
        { ...entry, reference: `${entry.tag}@${staleDigest}`, indexDigest: staleDigest },
      ],
    },
    repoDir,
    resolveTag,
    // Only the tag axis is under test here; the release axis must not reach
    // a registry for tags or build times it never looks at.
    listTags: async () => [],
    tagPublishedAt: async () => new Date(0).toISOString(),
    drift: false,
    packages: false,
    today,
  });
  const axis = result.images[0]?.axes.tag;
  if (axis?.status === "moved") {
    write(
      `sidecar pins: self-test passed. The check reported the deliberately stale pin as moved (${axis.pinnedDigest} -> ${axis.currentDigest}), so it is known to fire.\n`,
    );
    return true;
  }
  // The status alone hides the cause -- pipeline 278 read "unreachable" and
  // nothing about the missing Docker client behind it -- so the axis's own
  // summary, which carries the error message, goes on the line as well.
  const detail = axis?.summary ? ` (${axis.summary})` : "";
  write(
    `sidecar pins: self-test FAILED. The check did not fire on a deliberately stale pin for ${entry.tag}; it reported '${axis?.status ?? "nothing"}'${detail}. Do not trust a green run from this check until that is fixed.\n`,
  );
  return false;
}

/**
 * Axis 3's half of --red: fabricate a pin one release older than it really
 * is and insist the check calls it behind. Needs an entry with an actual
 * version to step back from, so it picks its own entry rather than reusing
 * axis 1's -- entries[0] is often a rolling tag (`node:24-alpine`), which
 * this axis never has anything to say about.
 */
async function runReleaseRedCheck({ policy, repoDir, listTags, entries, today, write }) {
  const entry = entries.find((candidate) => {
    const { tagName } = splitTagReference(candidate.tag);
    const parsed = parseVersionTag(tagName);
    return parsed.valid && !parsed.rolling;
  });
  if (!entry) {
    write(
      "sidecar pins: --red found no version-comparable image to test the upstream-release axis against; that part of the self-test is skipped.\n",
    );
    return true;
  }
  const { repository, tagName } = splitTagReference(entry.tag);
  const parsed = parseVersionTag(tagName);
  const decremented = decrementVersionParts(parsed.versionParts);
  if (!decremented) {
    write(
      `sidecar pins: --red cannot step ${entry.tag} back any further to test the upstream-release axis; that part of the self-test is skipped.\n`,
    );
    return true;
  }
  const fakeTagName = `${decremented.join(".")}${parsed.variant ? `-${parsed.variant}` : ""}`;
  const fakeTag = `${repository}:${fakeTagName}`;
  write(
    `sidecar pins: self-test. Pretending ${entry.tag} is pinned to ${fakeTag}, an older release than it really is, and asking the check whether upstream has published something newer. The minimum release age rule is switched off for this self-test: every release counts as old enough. Nothing is written.\n`,
  );
  const result = await checkPins({
    policy: { ...policy, containerImages: [{ ...entry, tag: fakeTag }] },
    repoDir,
    listTags,
    // The age rule is switched off: every release reads as built long ago, so
    // the self-test proves the version comparison, not today's build times.
    tagPublishedAt: async () => new Date(0).toISOString(),
    // Only the release axis is under test here; give axis 1 a resolver that
    // never shells out to the real docker CLI, so this half of --red does
    // not depend on Docker being present.
    resolveTag: async () => ({ indexDigest: null, platformDigest: null }),
    drift: false,
    packages: false,
    today,
  });
  const axis = result.images[0]?.axes.release;
  if (axis?.status === "behind") {
    write(
      `sidecar pins: self-test passed. The check reported the deliberately old pin as behind (${axis.pinnedVersion} -> ${axis.latestVersion}), so it is known to fire.\n`,
    );
    return true;
  }
  const detail = axis?.summary ? ` (${axis.summary})` : "";
  write(
    `sidecar pins: self-test FAILED. The check did not fire on a deliberately old release pin for ${fakeTag}; it reported '${axis?.status ?? "nothing"}'${detail}. Do not trust a green run from this check until that is fixed.\n`,
  );
  return false;
}

async function runRedSelfTest({ policy, repoDir, resolveTag, listTags, only, today, write }) {
  const entries = sidecarEntries(policy, only);
  if (entries.length === 0) {
    write("sidecar pins: --red found no image to test against.\n");
    return 1;
  }
  const tagPassed = await runTagRedCheck({
    policy,
    repoDir,
    resolveTag,
    entry: entries[0],
    today,
    write,
  });
  const releasePassed = await runReleaseRedCheck({
    policy,
    repoDir,
    listTags,
    entries,
    today,
    write,
  });
  return tagPassed && releasePassed ? 0 : 1;
}

export async function runSidecarPins(argv, deps = {}) {
  const {
    repoDir = REPO_DIR,
    resolveTag = dockerResolveTag,
    simulatePackages = dockerSimulatePackages,
    listTags = dockerListTags,
    tagPublishedAt = dockerTagPublishedAt,
    now = new Date(),
    today = new Date().toISOString().slice(0, 10),
    write = (text) => process.stdout.write(text),
    writeError = (text) => process.stderr.write(text),
  } = deps;

  let command;
  let options;
  try {
    ({ command, options } = parseArguments(argv));
  } catch (error) {
    writeError(`sidecar pins: ${error.message}\n`);
    return 2;
  }

  const policyPath = options.policy ?? join(repoDir, DEFAULT_POLICY_PATH);
  let policy;
  try {
    policy = readPolicy(policyPath);
    validateSupplyChainPolicy(policy, today);
  } catch (error) {
    writeError(`sidecar pins: ${error.message}\n`);
    return 2;
  }

  if (command === "sync") {
    try {
      const { changes, skipped } = await syncPins({
        policyPath,
        repoDir,
        resolveTag,
        only: options.only,
        today,
      });
      for (const skip of skipped) {
        write(`sidecar pins: ${skip.tag} skipped: ${skip.reason}\n`);
      }
      /* A skipped pin needs a manual re-pin: exit 2, the check's own "could
         not look", so automation never reads it as "nothing to do" (#1558). */
      const skippedExit = skipped.length > 0 ? 2 : 0;
      if (changes.length === 0) {
        write(
          skipped.length > 0
            ? "sidecar pins: nothing synced; every pin that could be synced already matches.\n"
            : "sidecar pins: nothing to sync; the policy already matches every file.\n",
        );
        return skippedExit;
      }
      for (const change of changes) {
        write(`sidecar pins: ${change.tag} synced from ${change.sourceLocation}\n`);
        write(`  reference: ${change.previousReference}\n`);
        write(`          -> ${change.reference}\n`);
        write(`  index:     ${change.previousIndexDigest}\n`);
        write(`          -> ${change.indexDigest}\n`);
        write(`  resolvedOn: ${today}\n`);
        for (const location of change.rewritten) {
          write(`  rewrote:   ${location}\n`);
        }
      }
      write(
        `sidecar pins: ${changes.length} entry/entries updated. Review the diff before committing.\n`,
      );
      return skippedExit;
    } catch (error) {
      writeError(`sidecar pins: ${error.message}\n`);
      return 1;
    }
  }

  if (options.red) {
    return runRedSelfTest({
      policy,
      repoDir,
      resolveTag,
      listTags,
      only: options.only,
      today,
      write,
    });
  }

  const result = await checkPins({
    policy,
    repoDir,
    resolveTag,
    simulatePackages,
    listTags,
    tagPublishedAt,
    now,
    packages: options.packages === true,
    offline: options.offline === true,
    only: options.only,
    today,
  });

  const report = renderReport(result);
  write(report);
  if (options.report) {
    writeFileSync(options.report, report, "utf8");
  }

  const updatesOnly = options["warn-package-updates"] === true ? onlyPackageUpdates(result) : null;
  if (updatesOnly) {
    write(`${PACKAGE_UPDATE_MARKER}${JSON.stringify(updatesOnly)}\n`);
    writeError(
      `sidecar pins: WARNING: ${updatesOnly.length} package update(s) inside unmoved pinned tags have no named exception. Every tag still resolves to its pin. The scheduled freshness check (\`check --packages\` without --warn-package-updates) still exits 1 on them until each has a \`stale-package\` exception (#1996).\n`,
    );
    return EXIT_ONLY_PACKAGE_UPDATES;
  }
  if (result.exitCode === 1) {
    writeError(
      "sidecar pins: at least one pin is behind. A moved tag, or a tag behind on releases, is re-pinned with `node scripts/sidecar-pins.mjs sync`; stale packages inside a current pin have no re-pin remedy and need upstream or a named expiring `stale-package` exception naming image, package, installedVersion and availableVersion (#740, #1950).\n",
    );
  } else if (result.exitCode === 2) {
    writeError(
      "sidecar pins: at least one image could not be checked, so this run proves nothing. Treated as a failure rather than a pass.\n",
    );
  } else {
    write("sidecar pins: nothing is behind.\n");
  }
  return result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href) {
  runSidecarPins(process.argv.slice(2))
    .then((status) => {
      process.exitCode = status;
    })
    .catch((error) => {
      process.stderr.write(
        `sidecar pins: ${error instanceof Error ? error.message : "failed."}\n`,
      );
      process.exitCode = 2;
    });
}
