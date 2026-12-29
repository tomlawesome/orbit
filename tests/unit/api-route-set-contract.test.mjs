import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * #735: the route-set contract for the Next.js -> SvelteKit API port.
 *
 * `src/app/` (the old Next.js routes) is gone (merge 2de45bc, ADR-0018).
 * Nothing else enumerates the SvelteKit side against a fixed list, so a
 * route that gets missed, renamed or left as an empty stub during the port
 * would only surface once its caller broke in production -- and for the
 * routes below, "its caller" is not `web/`, so a scan of what the front end
 * fetches would not have caught it either:
 *
 *  - `/api/auth/callback` is called by the identity provider's redirect, not
 *    by any Orbit code.
 *  - `/api/health` is called by the Dockerfile HEALTHCHECK and the installer.
 *  - `/api/push/config` and `/api/push/subscriptions` are kept and carried
 *    across the cut on the owner's ruling (2026-09-03): nothing in v19 calls
 *    them yet (the subscribe control is #763), but the back end works and the
 *    routes are not to be dropped for being unreferenced today.
 *
 * The list is every family, not the 24 ported first. ADR-0012's amendment
 * was clarified by the owner on 2026-09-03: the cut keeps what the new front
 * end NEEDS, not what it currently calls, and a working back end whose screen
 * is merely undrawn is needed -- #410 defers sixteen such surfaces to M9
 * because they are wanted. Only Next- and React-specific code goes.
 * `/api/documents/[documentId]/preview` is the case that exposed it: the item
 * screen says in a comment that the endpoint exists and that it deliberately
 * does not call it yet.
 *
 * EXPECTED_ROUTES is deliberately written out literally rather than derived
 * from any shared source, so a reviewer can read the intended surface
 * directly and a removed or renamed route fails loudly here instead of
 * silently shrinking the API.
 *
 * #1326: the handlers move, area by area, into the engine
 * (src/server/http/routes, one file per route). Both folders are counted while
 * both exist: together they must be exactly this list, with no route in both.
 */

const routesRoot = new URL("../../web/src/routes/api/", import.meta.url).pathname;

const HANDLER_NAMES = ["GET", "POST", "PUT", "PATCH", "DELETE"];

const EXPECTED_ROUTES = [
  // What this Orbit runs on, for the About page (#1256): any signed-in member.
  "/api/about",
  // How long, how many and how much exports are kept (#1792).
  "/api/admin/archive-storage",
  "/api/admin/contact",
  "/api/admin/documents/health",
  // Whether a document-KEK rotation is open and since when (#956).
  "/api/admin/documents/rotation",
  // The real Operations panel rows and build stamp (#1000).
  "/api/admin/health",
  // The mail size limit, set apart from the upload limit (#1388).
  "/api/admin/mail-limit",
  "/api/admin/mailbox",
  "/api/admin/maintenance",
  "/api/admin/operations",
  "/api/admin/operations/document-jobs/[jobId]",
  "/api/admin/operations/imap-test",
  "/api/admin/operations/smtp-test",
  // What the Sign-in providers card shows before anything is removed (#1676):
  // each linked issuer, its members, who would be stranded, who is primary.
  "/api/admin/provider-links",
  // Removing every member's link to a provider that has been turned off
  // (#1676): the issuer travels in the body, since it contains slashes.
  "/api/admin/provider-links/remove",
  "/api/admin/recovery-bundle",
  // Outgoing mail, set on the Mail card and stored in the sending row
  // (#1629, ADR-0017 amendment): read, and verify-then-save.
  "/api/admin/sending",
  // An administrator creates a system for a named owner (#1052): the flow
  // behind the Systems card's "new system" button, which was drawn from the
  // v19 mockup and left inert until the decision of 2026-09-19.
  "/api/admin/systems",
  // The document upload size limit an administrator sets (#1285).
  "/api/admin/upload-limit",
  "/api/admin/users",
  // An administrator sets or replaces a member's address, the way out for one
  // that cannot be decrypted (#1869): same-transaction audit, notice to the
  // old address after commit.
  "/api/admin/users/[userId]/email",
  // Admin-issued setup and recovery links (M7 slice 8, #911, ADR-0023 §3):
  // re-issues a `recovery` token for a local user who has forgotten their
  // password; the initial link comes back from the plain POST above.
  "/api/admin/users/[userId]/setup-link",
  // Deciding a pending sign-in (#1033, ADR-0027 §4): signed out by design --
  // the person reading the approval mail is not signed in, and answering does
  // not sign them in. The token in the body is its whole authorisation.
  "/api/auth/approve",
  // #1326 slice 6: what the approval page shows. It takes the token in the body
  // and writes nothing.
  "/api/auth/approve/view",
  "/api/auth/availability",
  // The claim (M7, ADR-0022 §2): signed out by design, and called by the
  // door and by the e2e claim helper, never by the identity provider.
  "/api/auth/bootstrap/claim",
  // The first administrator with a password (M7, ADR-0022 §2): the claim
  // cookie is its whole authorisation, and it is called by the first-run card.
  "/api/auth/bootstrap/local",
  "/api/auth/callback",
  // Linking a provider identity to the signed-in account (M7, ADR-0023 §6):
  // called by the settings sign-in-methods block, never by the provider.
  "/api/auth/link/oidc/start",
  // Local sign-in (M7, ADR-0023 §4): signed out by design, called by the door.
  "/api/auth/local/login",
  // The waiting tab's two routes (#1033, ADR-0027 §4, §8). Both are signed out
  // and both are authorised by the pending-sign-in cookie alone, never by
  // anything in the body: `pending` is where the session is finally minted,
  // for that browser and no other, and `resend` posts the link again inside
  // the send limits.
  "/api/auth/local/login/pending",
  "/api/auth/local/login/resend",
  // Saves the new password a refused sign-in made necessary (#1881): signed
  // out, authorised by the change-password hold cookie alone.
  "/api/auth/local/login/new-password",
  // Sets or changes the signed-in caller's own password (M7 slice 8, #911,
  // ADR-0023 §6-§7): a session route, guarded by `write()`.
  "/api/auth/local/password",
  // Asks for a link to reset a forgotten password (#2172, ADR-0055): signed
  // out by design, answers 202 for every input, called by the sign-in door.
  "/api/auth/local/reset",
  // Spends a setup or recovery link and signs its owner in (M7 slice 8,
  // #911, ADR-0023 §3): signed out by design, called by `/setup/<token>`.
  "/api/auth/local/setup",
  // #2172: whether a setup, recovery or reset link is still good, asked by
  // `/setup/<token>`'s load before it draws a form. Signed out by design; it
  // writes nothing.
  "/api/auth/local/setup/view",
  "/api/auth/login",
  // The caller's own sign-in methods and their removal (M7, ADR-0023 §6).
  "/api/auth/methods",
  "/api/auth/methods/local",
  "/api/auth/methods/oidc/[identityId]",
  // Whether a refused sign-in has marked the caller's password (#1033,
  // #1881): a session route, and a pure read.
  "/api/auth/sign-in-notice",
  "/api/auth/logout",
  "/api/auth/session",
  // #1326 slice 6: uses up the invited landing, which the session read did
  // before.
  "/api/auth/session/landed",
  // The OIDC step-up (M7, ADR-0023 §5): the challenge for a reader with no
  // password, called by every sensitive action's screen, never by the provider.
  "/api/auth/step-up/start",
  "/api/auth/sessions",
  "/api/auth/sessions/[sessionId]/revoke",
  "/api/auth/sessions/revoke",
  "/api/documents/[documentId]",
  "/api/documents/[documentId]/download",
  "/api/documents/[documentId]/preview",
  "/api/documents/[documentId]/restore",
  "/api/health",
  // #1316: the stage half of an all-or-nothing create -- a document stored
  // before any item exists, bound later by item.upsert's documentIds.
  "/api/households/[householdId]/documents",
  "/api/households/[householdId]/invitations",
  "/api/households/[householdId]/item-document-inspection",
  "/api/households/[householdId]/item-document-preview",
  "/api/households/[householdId]/items/[itemId]/documents",
  "/api/households/[householdId]/join-requests",
  "/api/households/[householdId]/lifecycle",
  "/api/households/[householdId]/members",
  "/api/households/[householdId]/portable-archives",
  "/api/households/[householdId]/portable-archives/[jobId]/retry",
  "/api/imap-inbox",
  "/api/imap-inbox/[receiptId]",
  "/api/imap-inbox/[receiptId]/attachments/[attachmentId]/preview",
  // #1326 slice 6: the two public reads the pages draw from while nobody is
  // signed in and while the key is unusable, and the two halves of an
  // invitation link: looking at it signed out, and taking it up signed in.
  "/api/instance/state",
  "/api/invitations/begin",
  "/api/invitations/redeem",
  "/api/maintenance",
  "/api/join-requests",
  "/api/join-requests/[requestId]",
  "/api/portable-archives/[archiveId]/download",
  "/api/portable-archives/import",
  "/api/portable-archives/preview",
  "/api/preferences",
  "/api/push/config",
  "/api/push/subscriptions",
  // #1326 slice 6: every release's notes, for the About page. Unlike
  // /api/whats-new it does not look at, or store, what the reader last saw.
  "/api/release-notes",
  "/api/reviewed-intake/approve",
  "/api/settings/mail-relay",
  "/api/settings/mail-relay/senders",
  "/api/settings/mail-relay/senders/[id]",
  "/api/settings/mail-relay/verification",
  "/api/settings/mail-relay/verify",
  "/api/settings/reminders",
  "/api/settings/sent",
  "/api/settings/tour",
  // The system-status drawer's own data (#863): any signed-in reader, not
  // only an administrator (#869's ruling put per-subsystem truth "behind
  // sign-in"), called by /home's #statusdrawer.
  "/api/system-status",
  // The what's-new notice (#1618): the reader's own unseen release notes, and its dismissal.
  "/api/whats-new",
  "/api/whats-new/dismiss",
  "/api/workspace",
  "/api/workspace/commands",
].sort();

// Walks web/src/routes/api recursively and returns every +server.js file,
// paired with the URL path SvelteKit's file-based router derives from its
// location ([param] directories included, +server.js stripped). None once the
// last handler has moved, and the folder is gone.
function collectServerFiles(dir, routePrefix = "/api") {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      return collectServerFiles(entryPath, `${routePrefix}/${entry.name}`);
    }
    if (entry.name === "+server.js") {
      return [{ routePath: routePrefix, filePath: entryPath }];
    }
    return [];
  });
}

// Source-text scan rather than a dynamic import: these modules import
// SvelteKit runtime aliases ($env/dynamic/private, $lib/server/*) that only
// resolve inside a SvelteKit/vite context, not plain Vitest. A regex over the
// exported bindings is enough to prove a real handler is exported, without
// needing to execute the module.
//
// T-Q5 (#1151): comments are stripped first. The regex alone matched a
// commented-out or dead `// export function GET() {}` just as readily as a
// live one -- a route stubbed out mid-edit still "satisfied" this contract.
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function exportedHandlers(source) {
  const live = stripComments(source);
  return HANDLER_NAMES.filter((name) => {
    const asFunction = new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`);
    const asConst = new RegExp(`export\\s+const\\s+${name}\\s*=`);
    return asFunction.test(live) || asConst.test(live);
  });
}

// The engine's folder: `routes/about.ts` is /api/about, a [param] folder as in
// Kit. Every module there is a route but a test beside one, so a helper put
// there fails the exact list. Absent until the first handler moves.
const engineRoot = new URL("../../src/server/http/routes/", import.meta.url).pathname;

function collectEngineFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) return collectEngineFiles(entryPath);
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) return [];
    return [{ routePath: `/api/${relative(engineRoot, entryPath).replace(/\.ts$/, "")}`, filePath: entryPath }];
  });
}

const routeFiles = [...collectServerFiles(routesRoot), ...collectEngineFiles(engineRoot)];

// #1399 (#1316): the document-draft feature is removed. Its two routes,
// `POST /api/documents/{id}/draft` and `POST /api/document-drafts/{draftId}/approve`,
// are absent from EXPECTED_ROUTES above, so the exact-set test already fails if
// either returns. The `document_drafts` table is gone too (migration 0053), so
// only the module and its importers are checked here.
const repoRoot = new URL("../../", import.meta.url).pathname;
const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]s|svelte)$/;
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", ".svelte-kit", "build", "dist", "coverage"]);

function collectSourceFiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // A folder listed a moment ago can be gone too, as readIfStillThere says.
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    const entryPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      return SKIPPED_DIRECTORIES.has(entry.name) ? [] : collectSourceFiles(entryPath);
    }
    return SOURCE_EXTENSIONS.test(entry.name) ? [entryPath] : [];
  });
}

// A file listed a moment ago can be gone by the time it is read: another test
// file may create and remove one of its own while this scan runs (#1794,
// scripts/web-server-in-process.test.mjs writes scripts/index.js). Such a file
// is no module of the repository, so it is skipped; any other error still fails.
function readIfStillThere(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

// Any quoted module specifier ending in `document-drafts` (optionally .js/.ts):
// static and dynamic imports, re-exports and vi.mock all name the module this
// way. Route paths such as "document-drafts/[draftId]/approve" do not end there.
const DRAFT_MODULE_SPECIFIER = /["'`][^"'`\n]*\/document-drafts(?:\.[jt]s)?["'`]/;

describe("SvelteKit API route-set contract (#735)", () => {
  it("finds route files to check, so a misconfigured glob cannot silently empty this test", () => {
    expect(routeFiles.length).toBeGreaterThan(20);
  });

  it("has no route in both folders (#1326)", () => {
    const paths = routeFiles.map((file) => file.routePath);
    expect(paths.filter((path, at) => paths.indexOf(path) !== at)).toEqual([]);
  });

  it("has exactly the expected route families, both folders together -- no fewer, no more", () => {
    const actual = routeFiles.map((file) => file.routePath).sort();
    expect(actual).toEqual(EXPECTED_ROUTES);
  });

  it.each(routeFiles.map((file) => [file.routePath, file.filePath]))(
    "%s exports at least one HTTP handler",
    (routePath, filePath) => {
      const source = readFileSync(filePath, "utf8");
      const handlers = exportedHandlers(source);
      expect(
        handlers.length,
        `${routePath} (${filePath}) exports no GET/POST/PUT/PATCH/DELETE handler -- ` +
          `an empty or stub route file cannot satisfy the route-set contract.`,
      ).toBeGreaterThan(0);
    },
  );
});

describe("exportedHandlers (#1151 T-Q5)", () => {
  it("does not count a commented-out export as a live handler", () => {
    expect(exportedHandlers("// export function GET() {}")).toEqual([]);
    expect(exportedHandlers("/* export const POST = async () => {}; */")).toEqual([]);
  });

  it("still finds a real handler sitting next to a dead one", () => {
    expect(exportedHandlers("// export function GET() {}\nexport function POST() {}")).toEqual(["POST"]);
  });
});

describe("document drafts are gone (#1399)", () => {
  it("has no src/server/document-drafts module", () => {
    expect(existsSync(join(repoRoot, "src/server/document-drafts.ts"))).toBe(false);
  });

  it("has no route directory for document drafts", () => {
    expect(existsSync(join(routesRoot, "document-drafts"))).toBe(false);
    expect(existsSync(join(routesRoot, "documents/[documentId]/draft"))).toBe(false);
  });

  it("is imported, mocked or re-exported by no module in src, web/src, tests or scripts", () => {
    const importers = ["src", "web/src", "tests", "scripts"]
      .map((directory) => join(repoRoot, directory))
      .filter((directory) => existsSync(directory))
      .flatMap(collectSourceFiles)
      .filter((file) => !file.endsWith("/api-route-set-contract.test.mjs"))
      .filter((file) => {
        const source = readIfStillThere(file);
        return source !== null && DRAFT_MODULE_SPECIFIER.test(stripComments(source));
      })
      .map((file) => file.slice(repoRoot.length));
    expect(importers).toEqual([]);
  });
});

describe("readIfStillThere (#1794)", () => {
  it("returns null for a vanished file, the text for a present one, and still throws for a directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "read-if-still-there-"));
    try {
      const present = join(dir, "present.js");
      writeFileSync(present, "export const a = 1;\n");
      mkdirSync(join(dir, "folder"));
      expect(readIfStillThere(join(dir, "gone.js"))).toBeNull();
      expect(readIfStillThere(present)).toBe("export const a = 1;\n");
      expect(() => readIfStillThere(join(dir, "folder"))).toThrow(/EISDIR/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("DRAFT_MODULE_SPECIFIER (#1399)", () => {
  it("matches the ways a module can name the draft module", () => {
    for (const text of [
      'import { x } from "./document-drafts";',
      'import { x } from "@/server/document-drafts";',
      'import { x } from "orbit/server/document-drafts";',
      'vi.mock("./document-drafts.js", () => ({}));',
      'await import("../src/server/document-drafts.ts");',
    ]) {
      expect(DRAFT_MODULE_SPECIFIER.test(text), text).toBe(true);
    }
  });

  it("does not match unrelated names", () => {
    for (const text of [
      'loadRoute("document-drafts/[draftId]/approve")',
      'import { x } from "./document-draft-helpers";',
      'import { x } from "./document-worker";',
    ]) {
      expect(DRAFT_MODULE_SPECIFIER.test(text), text).toBe(false);
    }
  });
});

// #1794: a folder listed a moment ago can be gone by the time the walk reads it.
describe("collectSourceFiles", () => {
  it("skips a folder that has vanished since it was listed", () => {
    const gone = join(tmpdir(), `orbit-1794-vanished-${process.pid}`);
    expect(collectSourceFiles(gone)).toEqual([]);
  });

  it("still throws on any other error", () => {
    const dir = mkdtempSync(join(tmpdir(), "orbit-1794-"));
    try {
      const file = join(dir, "a-file.mjs");
      writeFileSync(file, "");
      expect(() => collectSourceFiles(file)).toThrow(/ENOTDIR/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
