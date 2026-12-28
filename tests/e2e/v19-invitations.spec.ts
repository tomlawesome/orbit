import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { householdRegister, sessionHeaders } from "./support/households";
import { newestInvitationUid, waitForInvitationLink } from "./support/mail";
import { claimInstanceAsAdministrator } from "./support/bootstrap";
import { workerAccount, workerEmail } from "./support/worker-identity";
import { resetDatabaseBetweenSpecFiles } from "./support/database";
import { bodyClassSeen, witnessBodyClasses } from "./support/arrival";
import { SETTLE } from "./support/settle";
import { signIn } from "./support/signed-in";

/* #1077: back to the stack's own seed before this file's setup runs, so the
   lists these specs walk carry nothing an earlier spec left behind. */
resetDatabaseBetweenSpecFiles();

/**
 * #481: THE MAILED INVITATION, end to end. An owner sends one to an address
 * with no Orbit account yet, and that address ends up a member -- with no
 * interception anywhere. The mail is a real SMTP delivery to the disposable
 * GreenMail sidecar, read back the way a real mail client would
 * (tests/e2e/support/mail.ts), and the invitee signs in through the real
 * identity provider.
 *
 * The mail's own words are a placeholder -- src/server/invitations/mail.ts
 * says so directly, the owner is still choosing a direction on #481 -- so
 * nothing here is asserted against them. The only thing pulled out of the
 * mail is the `/invite/<token>` link.
 *
 * "Orbit Newcomer" is the one identity in tests/oidc/server.mjs that belongs
 * to nothing between specs (v19-arrival.spec.ts's own comment explains why:
 * the database is never reset between specs, so a dedicated identity is the
 * only way to have a reader with no membership at all). This spec hands that
 * newcomer a real membership, so it ends by hard-deleting the household it
 * joined -- the same #730 sweep every other spec's fixtures get -- which
 * cascades the membership away too and gives the invariant back.
 */

/* The second test of this file, an invited reader's arrival never drawing the
   chooser (#871), moved to web/tests/rig/v19-invitations.spec.js (#1611). */

/* #1080: this worker's own identities, resolved lazily (worker env only).
   The invited address must be the newcomer identity's own, so the invite
   mail lands in the mailbox that identity signs in from. */
const OWNER_ACCOUNT = () => workerAccount("member");
const ADMIN_ACCOUNT = () => workerAccount("administrator");
const NEWCOMER_ACCOUNT = () => workerAccount("newcomer");
const NEWCOMER_EMAIL = () => workerEmail("newcomer");
const HOUSEHOLD = `Invitation Proving Ground ${Date.now()}`;

const households = householdRegister();
let seeded = false;

async function createHousehold(page: Page, name: string) {
  const headers = await sessionHeaders(page);
  const response = await page.request.post("/api/workspace/commands", {
    headers,
    data: {
      type: "household.create",
      household: { id: randomUUID(), name, timezone: "Europe/London", currency: "GBP", onboardingComplete: true },
    },
  });
  if (!response.ok()) throw new Error(`household.create failed: ${response.status()} ${await response.text()}`);
  const { workspace } = (await response.json()) as {
    workspace: { households: { id: string; name: string; canManage: boolean }[] };
  };
  const created = workspace.households.find((one) => one.name === name);
  if (!created) throw new Error("household.create did not return the household it just made");
  return created;
}

async function workspaceOf(page: Page) {
  const response = await page.request.get("/api/workspace", { maxRetries: 2 });
  if (!response.ok()) throw new Error(`workspace read failed: ${response.status()}`);
  const { workspace } = (await response.json()) as {
    workspace: { households: { id: string; name: string; canManage: boolean }[] };
  };
  return workspace;
}

test.afterAll(async ({ browser }) => {
  if (!seeded) return;
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  try {
    /* #1080: the sweep's hard delete is an instance-admin power. */
    await signIn(page, { account: ADMIN_ACCOUNT() });
    await households.sweep(page);
  } finally {
    await context.close();
  }
});

test("a mailed invitation makes a stranger a member, through the real pipe", async ({ page, browser }) => {
  test.setTimeout(180_000);

  /* Only an administrator can hard-delete a household in the cleanup below,
     and since ADR-0022 nobody is promoted by signing in: the instance is
     claimed with the code from its own log. Idempotent, as both callers
     below need it. */
  await claimInstanceAsAdministrator(browser);

  await signIn(page, { account: OWNER_ACCOUNT() });
  const created = await createHousehold(page, HOUSEHOLD);
  households.track(created);
  seeded = true;
  expect(created.canManage).toBe(true);

  const headers = await sessionHeaders(page);
  const invitationMark = await newestInvitationUid(NEWCOMER_EMAIL(), HOUSEHOLD);
  const sendResponse = await page.request.post(`/api/households/${created.id}/invitations`, {
    headers,
    data: { email: NEWCOMER_EMAIL() },
  });
  expect(sendResponse.ok(), `invitation send failed: ${sendResponse.status()}`).toBe(true);

  // The real pipe: SMTP delivery to GreenMail, read back like a real client.
  const link = await waitForInvitationLink(NEWCOMER_EMAIL(), HOUSEHOLD, invitationMark);
  expect(link).toMatch(/\/invite\//u);

  // #871: redemption now lands on the arrival at `/` -- the newcomer's own
  // climb, sky and count -- before moving on to `/home`. Reduced motion
  // collapses that to a beat rather than a wait, so this journey's own
  // assertion (a member ends up on their household) stays exactly as fast
  // and exactly as it read before that changed.
  const newcomerContext = await browser.newContext({ ignoreHTTPSErrors: true, reducedMotion: "reduce" });
  const newcomerPage = await newcomerContext.newPage();
  try {
    await newcomerPage.goto(link);
    // Signed out: the load handler parks the token in its own cookie and
    // sends the browser to the identity provider -- the same door every
    // other spec signs in through.
    await newcomerPage.getByRole("link", { name: NEWCOMER_ACCOUNT() }).click();
    // The callback reads the parked token back, redeems it, and lands here.
    await expect(newcomerPage).toHaveURL(/\/home$/, { timeout: 30_000 });

    const workspace = await workspaceOf(newcomerPage);
    const joined = workspace.households.find((one) => one.id === created.id);
    expect(joined, "the invited household is not in the newcomer's own workspace").toBeTruthy();
    expect(joined?.canManage).toBe(false);
  } finally {
    await newcomerContext.close();
  }
});

/*
 * #1326: THE WELCOME, AND WHAT USES IT UP. The invited landing is a cookie the
 * server sets with the redemption. Reading the session leaves it there; the
 * arrival says it has played by POST /api/auth/session/landed, and that clears
 * it. Each welcome sends that POST once, so the POSTs counted here are the
 * welcomes that began; `showwarp` on <body> is the climb itself.
 */
const LANDED = "/api/auth/session/landed";

/** A new household of the owner's, and the link its invitation mailed to the newcomer. */
async function inviteTheNewcomer(page: Page, name: string) {
  await signIn(page, { account: OWNER_ACCOUNT() });
  const created = await createHousehold(page, name);
  households.track(created);
  seeded = true;
  const mark = await newestInvitationUid(NEWCOMER_EMAIL(), name);
  const sent = await page.request.post(`/api/households/${created.id}/invitations`, {
    headers: await sessionHeaders(page),
    data: { email: NEWCOMER_EMAIL() },
  });
  expect(sent.ok(), `invitation send failed: ${sent.status()}`).toBe(true);
  return waitForInvitationLink(NEWCOMER_EMAIL(), name, mark);
}

async function saysJustJoined(page: Page) {
  const response = await page.request.get("/api/auth/session");
  expect(response.status()).toBe(200);
  return ((await response.json()) as { justJoined?: boolean }).justJoined === true;
}

const theClimbPlays = (page: Page) =>
  expect.poll(() => bodyClassSeen(page, "showwarp"), { timeout: SETTLE }).toBe(true);

test("the invited welcome plays again on a reload until the page has told the server it played, and then not again (#1326)", async ({ page, browser }) => {
  test.setTimeout(180_000);
  await claimInstanceAsAdministrator(browser);
  const link = await inviteTheNewcomer(page, `Invitation Welcome ${Date.now()}`);

  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const reader = await context.newPage();
  try {
    await signIn(reader, { account: NEWCOMER_ACCOUNT() });
    await witnessBodyClasses(reader);
    let welcomes = 0;
    reader.on("request", (request) => { if (new URL(request.url()).pathname === LANDED) welcomes += 1; });

    /* The POST never arrives: the welcome still plays, and is still owed. */
    await context.route(`**${LANDED}`, (route) => route.abort());
    await reader.goto(link);
    await expect(reader).toHaveURL(/\/$/);
    await theClimbPlays(reader);
    await expect.poll(() => welcomes, { timeout: SETTLE }).toBe(1);
    expect(await saysJustJoined(reader), "a welcome the server was never told of is still owed").toBe(true);

    /* It arrives: the reload plays the welcome once more, and that uses it up. */
    await context.unroute(`**${LANDED}`);
    const landed = reader.waitForResponse((response) => new URL(response.url()).pathname === LANDED);
    await reader.reload();
    await theClimbPlays(reader);
    expect((await landed).status()).toBe(204);
    expect(await saysJustJoined(reader), "the welcome was used up").toBe(false);
    expect(welcomes).toBe(2);

    /* Not again: the next reload is an ordinary return visit, handed on to /home. */
    await reader.reload();
    await expect(reader).toHaveURL(/\/home$/, { timeout: SETTLE });
    expect(welcomes, "a third welcome played").toBe(2);
    expect(await bodyClassSeen(reader, "showwarp"), "showwarp seen on /home").toBe(false);
  } finally {
    await context.close();
  }
});

test("opening /home in a second tab first does not lose the invited welcome (#1326)", async ({ page, browser }) => {
  test.setTimeout(180_000);
  await claimInstanceAsAdministrator(browser);
  const link = await inviteTheNewcomer(page, `Invitation Second Tab ${Date.now()}`);

  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const reader = await context.newPage();
  try {
    await signIn(reader, { account: NEWCOMER_ACCOUNT() });
    await witnessBodyClasses(reader);

    /* Redeemed, with the browser's own cookies, and the redirect to `/` not followed yet. */
    const redeemed = await context.request.get(link, { maxRedirects: 0 });
    expect(redeemed.status()).toBe(303);
    expect(redeemed.headers().location).toBe("/");

    /* The second tab asks for the session first. */
    const second = await context.newPage();
    const asked = second.waitForResponse((response) => new URL(response.url()).pathname === "/api/auth/session");
    await second.goto("/home");
    expect((await asked).status()).toBe(200);

    const landed = reader.waitForResponse((response) => new URL(response.url()).pathname === LANDED);
    await reader.goto("/");
    await theClimbPlays(reader);
    expect((await landed).status()).toBe(204);
  } finally {
    await context.close();
  }
});
