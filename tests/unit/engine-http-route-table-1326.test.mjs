import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import { engineHttp } from "../support/engine-http.mjs";

/*
 * #1326: the engine's route table is held to its files. Every entry's own
 * `load` runs here, with nothing stood in for: no module may ask for a
 * database just by being loaded, and what a file exports is exactly its
 * route's methods and nothing else. A typo in one import, or a constant left
 * among the exports, is otherwise only found on that route's first request.
 */
const COLD_IMPORT_TIMEOUT_MS = 30_000;
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Every route the engine answers, with the methods it had before it moved. */
const METHODS = {
  "/api/about": ["GET"],
  "/api/admin/archive-storage": ["GET", "POST"],
  "/api/admin/contact": ["GET", "POST"],
  "/api/admin/documents/health": ["GET"],
  "/api/admin/documents/rotation": ["GET"],
  "/api/admin/health": ["GET"],
  "/api/admin/mail-limit": ["GET", "POST"],
  "/api/admin/mailbox": ["GET", "POST"],
  "/api/admin/maintenance": ["GET", "POST"],
  "/api/admin/operations": ["GET"],
  "/api/admin/operations/document-jobs/[jobId]": ["POST"],
  "/api/admin/operations/imap-test": ["POST"],
  "/api/admin/operations/smtp-test": ["POST"],
  "/api/admin/provider-links": ["GET"],
  "/api/admin/provider-links/remove": ["POST"],
  "/api/admin/recovery-bundle": ["GET"],
  "/api/admin/sending": ["GET", "POST"],
  "/api/admin/systems": ["POST"],
  "/api/admin/upload-limit": ["GET", "POST"],
  "/api/admin/users": ["GET", "PATCH", "POST", "PUT"],
  "/api/admin/users/[userId]/email": ["PUT"],
  "/api/admin/users/[userId]/setup-link": ["POST"],
  "/api/auth/approve": ["POST"],
  "/api/auth/approve/view": ["POST"],
  "/api/auth/availability": ["GET"],
  "/api/auth/bootstrap/claim": ["POST"],
  "/api/auth/bootstrap/local": ["POST"],
  "/api/auth/callback": ["GET"],
  "/api/auth/link/oidc/start": ["POST"],
  "/api/auth/local/login": ["POST"],
  "/api/auth/local/login/new-password": ["POST"],
  "/api/auth/local/login/pending": ["POST"],
  "/api/auth/local/login/resend": ["POST"],
  "/api/auth/local/password": ["POST"],
  "/api/auth/local/reset": ["POST"],
  "/api/auth/local/setup": ["POST"],
  "/api/auth/local/setup/view": ["POST"],
  "/api/auth/login": ["GET"],
  "/api/auth/logout": ["POST"],
  "/api/auth/methods": ["GET"],
  "/api/auth/methods/local": ["DELETE"],
  "/api/auth/methods/oidc/[identityId]": ["DELETE"],
  "/api/auth/session": ["GET"],
  "/api/auth/session/landed": ["POST"],
  "/api/auth/sessions": ["GET"],
  "/api/auth/sessions/[sessionId]/revoke": ["POST"],
  "/api/auth/sessions/revoke": ["POST"],
  "/api/auth/sign-in-notice": ["GET"],
  "/api/auth/step-up/start": ["POST"],
  "/api/documents/[documentId]": ["DELETE"],
  "/api/documents/[documentId]/download": ["GET"],
  "/api/documents/[documentId]/preview": ["GET"],
  "/api/documents/[documentId]/restore": ["POST"],
  "/api/health": ["GET"],
  "/api/households/[householdId]/documents": ["POST"],
  "/api/households/[householdId]/invitations": ["DELETE", "GET", "POST"],
  "/api/households/[householdId]/item-document-inspection": ["POST"],
  "/api/households/[householdId]/item-document-preview": ["POST"],
  "/api/households/[householdId]/items/[itemId]/documents": ["GET", "POST"],
  "/api/households/[householdId]/join-requests": ["POST"],
  "/api/households/[householdId]/lifecycle": ["POST"],
  "/api/households/[householdId]/members": ["DELETE", "GET", "PATCH", "POST"],
  "/api/households/[householdId]/portable-archives": ["GET", "POST"],
  "/api/households/[householdId]/portable-archives/[jobId]/retry": ["POST"],
  "/api/imap-inbox": ["GET"],
  "/api/imap-inbox/[receiptId]": ["DELETE", "GET", "PUT"],
  "/api/imap-inbox/[receiptId]/attachments/[attachmentId]/preview": ["GET"],
  "/api/instance/state": ["GET"],
  "/api/invitations/begin": ["POST"],
  "/api/invitations/redeem": ["POST"],
  "/api/maintenance": ["GET"],
  "/api/join-requests": ["GET"],
  "/api/join-requests/[requestId]": ["POST"],
  "/api/portable-archives/[archiveId]/download": ["GET"],
  "/api/portable-archives/import": ["POST"],
  "/api/portable-archives/preview": ["POST"],
  "/api/preferences": ["PUT"],
  "/api/push/config": ["GET"],
  "/api/push/subscriptions": ["DELETE", "POST"],
  "/api/release-notes": ["GET"],
  "/api/reviewed-intake/approve": ["POST"],
  "/api/settings/mail-relay": ["GET", "PUT"],
  "/api/settings/mail-relay/senders": ["GET", "POST"],
  "/api/settings/mail-relay/senders/[id]": ["DELETE"],
  "/api/settings/mail-relay/verification": ["POST"],
  "/api/settings/mail-relay/verify": ["GET"],
  "/api/settings/reminders": ["GET", "PUT"],
  "/api/settings/sent": ["GET"],
  "/api/settings/tour": ["GET", "PUT"],
  "/api/system-status": ["GET"],
  "/api/whats-new": ["GET"],
  "/api/whats-new/dismiss": ["POST"],
  "/api/workspace": ["GET"],
  "/api/workspace/commands": ["POST"],
};

/** The literal list of routes, read from the test that holds it: the one copy. */
function expectedRoutes() {
  const contract = readFileSync(new URL("./api-route-set-contract.test.mjs", import.meta.url), "utf8");
  const list = /^const EXPECTED_ROUTES = \[\n([\s\S]*?)^\]\.sort\(\);$/mu.exec(contract)?.[1] ?? "";
  return [...list.matchAll(/^ {2}"(\/api\/[^"]+)",$/gmu)].map((match) => match[1]).sort();
}

describe("the engine's route table (#1326)", () => {
  let routes;
  beforeAll(async () => { ({ routes } = await engineHttp("routes")); }, COLD_IMPORT_TIMEOUT_MS);

  it("has the routes of the literal list, each once, and this file has the methods of each", () => {
    const expected = expectedRoutes();
    expect(expected.length, "the list was not read").toBeGreaterThan(50);
    expect(Object.keys(METHODS).sort()).toEqual(expected);
    expect(routes.map((route) => route.id).sort()).toEqual(expected);
  });

  /* One test a route, so the modules load one at a time and a bad one is named. */
  it.each(Object.entries(METHODS))("%s loads its module, which exports %j and nothing else", async (id, methods) => {
    const route = routes.find((one) => one.id === id);
    expect(route, `the table has no ${id}`).toBeDefined();
    const module = await route.load();
    expect(Object.keys(module).sort()).toEqual(methods);
    for (const method of methods) expect(module[method], method).toBeTypeOf("function");
  });
});

describe("nothing of the API is left in the shell (#1326)", () => {
  // chunk-inputs: src/** tests/** web/src/** web/tests/**
  function files(directory) {
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name === "node_modules") return [];
      const path = join(directory, entry.name);
      return entry.isDirectory() ? files(path) : [path];
    });
  }

  it("has no +server file under web/src/routes/api", () => {
    const left = files(join(ROOT, "web/src/routes/api")).filter((file) => /\/\+server\.[jt]s$/u.test(file));
    expect(left.map((file) => file.slice(ROOT.length))).toEqual([]);
  });

  it("has no web/src/lib/server/api.js, and nothing that imports it by its alias or by its path", () => {
    const gone = join(ROOT, "web/src/lib/server/api");
    const imports = /(?:\bfrom|\bimport|\bimport\s*\(|\bvi\.(?:do)?mock\s*\()\s*["'](\$lib\/|\.{1,2}\/)([^"'\n]+)["']/gu;
    const sources = ["src", "tests", "web/src", "web/tests"].flatMap((root) => files(join(ROOT, root))).filter((file) => /\.(?:[cm]?[jt]s|svelte)$/u.test(file));
    expect(sources.length).toBeGreaterThan(500);
    const found = sources.filter((file) =>
      [...readFileSync(file, "utf8").matchAll(imports)].some(([, start, rest]) => {
        const target = start === "$lib/" ? join(ROOT, "web/src/lib", rest) : resolve(dirname(file), start + rest);
        return target.replace(/\.js$/u, "") === gone;
      }));
    expect(found.map((file) => file.slice(ROOT.length))).toEqual([]);
    expect(existsSync(`${gone}.js`)).toBe(false);
  });
});
