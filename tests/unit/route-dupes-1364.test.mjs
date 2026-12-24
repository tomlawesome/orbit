import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/*
 * #1364: what several routes used to spell out is written once, in the engine.
 * Each rule below reads the syntax of the route files, so a comment never
 * counts, and refuses one duplicate if it comes back. Each has planted samples
 * it must refuse, and the shared form beside them, which it must let through.
 */
const ROUTES = fileURLToPath(new URL("../../src/server/http/routes", import.meta.url));
const PREVIEW = "households/[householdId]/item-document-preview.ts";
const MAIL_RELAY = "settings/mail-relay.ts";

const sources = [
  ...readdirSync(ROUTES, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts")).map((name) => join(ROUTES, name)),
  join(ROUTES, "../token-body.ts"),
].map((path) => ({ file: relative(ROUTES, path), text: readFileSync(path, "utf8") }));

/** Every node under `root` that `test` picks. */
function within(root, test) {
  const found = [];
  const visit = (node) => {
    if (test(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}
const nodes = (text, test) => within(ts.createSourceFile("route.ts", text, ts.ScriptTarget.Latest, true), test);

/** A literal's text, or the fixed parts of a template. */
const words = (node) => ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) ? node.text : null;
const named = (...names) => (node) => ts.isIdentifier(node) && names.includes(node.text);
/** `<something>.method(...)`. */
const calls = (node, method) => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === method;
/** A bound written as a number on a Zod text: `z.string()...max(60)`. */
const textBound = (method, value) => (node) =>
  calls(node, method) && /^z\s*\.\s*(string|email)\(/u.test(node.expression.expression.getText())
  && node.arguments.some((one) => ts.isNumericLiteral(one) && Number(one.text) === value);
const readsHeader = (...names) => (node) => calls(node, "get") && node.arguments.some((one) => names.includes(words(one)));

/** `request.json()` whose failure is swallowed: a `.catch` on it, or a `try` whose `catch` throws nothing. */
function lenientBody(node) {
  if (!calls(node, "json") || !/\brequest$/u.test(node.expression.expression.getText())) return false;
  if (ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === "catch") return true;
  for (let at = node; at.parent && !ts.isFunctionLike(at); at = at.parent) {
    if (ts.isTryStatement(at.parent) && at.parent.tryBlock === at && at.parent.catchClause) {
      return within(at.parent.catchClause, ts.isThrowStatement).length === 0;
    }
  }
  return false;
}

const JOB_STATUSES = '["pending", "processing", "retry", "completed", "failed", "cancelled"]';

/** `except`: a file the rule leaves alone, and why is said beside it. */
const RULES = [
  {
    name: "the household name's limit",
    refuses: textBound("max", 60),
    samples: ["z.object({ confirmation: z.string().min(1).max(60) })"],
    shared: "z.object({ confirmation: z.string().min(1).max(HOUSEHOLD_NAME_LIMIT) })",
  },
  {
    name: "the invitation address's bounds",
    refuses: (node) => textBound("min", 3)(node) || textBound("max", 320)(node),
    samples: ["z.string().min(3).max(INVITATION_ADDRESS_MAX)", "z.string().min(INVITATION_ADDRESS_MIN).max(320)"],
    shared: "z.string().min(INVITATION_ADDRESS_MIN).max(INVITATION_ADDRESS_MAX)",
  },
  {
    name: "the job statuses",
    refuses: (node) => ts.isArrayLiteralExpression(node) && ["pending", "processing", "retry"].every((one) => node.elements.some((element) => words(element) === one)),
    samples: [`z.enum(${JOB_STATUSES})`, `const statuses = ${JOB_STATUSES} as const;`],
    shared: "z.enum(documentJobStatus.enumValues)",
  },
  {
    name: "the refusal of a password outside its bounds",
    refuses: (node) => /^password_rejected$|Use a password of at (least|most)/u.test(words(node) ?? ""),
    samples: [
      'throw new AuthError("password_rejected", rejectionMessage(rejection), 400);',
      "const message = short ? `Use a password of at least ${MIN_PASSWORD_LENGTH} characters` : other;",
      "const message = short ? other : `Use a password of at most ${MAX_PASSWORD_LENGTH} characters`;",
    ],
    shared: "assertPasswordBounds(password); // answers password_rejected",
  },
  {
    name: "hashing behind the password gate",
    refuses: named("hashPassword", "VerificationGateRefusedError"),
    samples: ["const hash = await hashPassword(password);", "if (error instanceof VerificationGateRefusedError) throw tooMany;"],
    shared: "const passwordHash = await hashNewPassword(password);",
  },
  {
    name: "the lenient body parse",
    refuses: lenientBody,
    // `settings/mail-relay` swallows its body too, but #1364 does not name it.
    except: [MAIL_RELAY],
    samples: [
      "let body = {}; try { const parsed = await event.request.json(); if (parsed) body = parsed; } catch { /* the checks below answer */ }",
      "const body = await request.json().catch(() => null);",
    ],
    shared: "const body = await readLenientJson(event.request); const strict = schema.parse(await event.request.json());",
  },
  {
    name: "the start of an OIDC sign-in",
    refuses: named("sealLoginTransaction", "setTransactionCookie", "createAuthorizationUrl", "randomUrlSafe"),
    samples: [
      "const sealed = await sealLoginTransaction(transaction, config);",
      "setTransactionCookie(event.cookies, sealed, config);",
      "const location = createAuthorizationUrl(config.oidc, metadata, transaction).href;",
      "const transaction = { state: randomUrlSafe() };",
    ],
    shared: "const location = await startOidc(event, config, { returnTo, linkUserId: session.user.id });",
  },
  {
    name: "the document's filename header",
    refuses: readsHeader("x-orbit-filename"),
    /* The preview's own read stays until somebody decides: the build drops its
       decoding check, the recorded answers hold that, and the shared function
       would bring the 422 back. */
    except: [PREVIEW],
    samples: ['const encoded = event.request.headers.get("x-orbit-filename");'],
    shared: "const filename = documentFilename(event.request.headers);",
  },
  {
    name: "the document's size header",
    refuses: readsHeader("content-length", "x-orbit-declared-bytes"),
    samples: ['const size = event.request.headers.get("content-length");', 'const size = headers.get("x-orbit-declared-bytes");'],
    shared: 'const size = declaredBytes(event.request.headers, "x-orbit-declared-bytes");',
  },
  {
    name: "the saving of preferences, and its cancelling of deliveries",
    refuses: named("notificationDeliveries", "userPreferences"),
    samples: ['await transaction.update(notificationDeliveries).set({ status: "cancelled" });', "await getDb().insert(userPreferences).values(carried);"],
    shared: "const saved = await savePreferences(session.user.id, preference);",
  },
];

describe("a rule the routes share is written once (#1364)", () => {
  it("reads the route files", () => {
    const files = sources.map((source) => source.file);
    expect(files).toEqual(expect.arrayContaining([PREVIEW, MAIL_RELAY, "auth/login.ts", "preferences.ts", "../token-body.ts"]));
  });

  describe.each(RULES)("$name", ({ refuses, samples, shared, except = [] }) => {
    it.each(samples)("refuses %s", (sample) => {
      expect(nodes(sample, refuses)).not.toEqual([]);
    });

    it("lets the shared form through", () => {
      expect(nodes(shared, refuses).map((node) => node.getText())).toEqual([]);
    });

    it("is in no route", () => {
      const found = sources.filter(({ file, text }) => !except.includes(file) && nodes(text, refuses).length > 0);
      expect(found.map((source) => source.file)).toEqual([]);
    });
  });
});
