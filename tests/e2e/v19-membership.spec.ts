import { expect, test, type Browser, type Page } from "@playwright/test";
import { answerTo } from "./support/answers";
import { cleanupHousehold, householdRegister, sessionHeaders } from "./support/households";
import { claimInstanceAsAdministrator } from "./support/bootstrap";
import { homeIsLive } from "./support/keyboard";
import { workerAccount } from "./support/worker-identity";
import { resetDatabaseBetweenSpecFiles } from "./support/database";
import { signIn } from "./support/signed-in";

/* #1077: back to the stack's own seed before this file's setup runs, so the
   lists these specs walk carry nothing an earlier spec left behind. */
resetDatabaseBetweenSpecFiles();

/**
 * #453: membership and the empty sky (§11). A newcomer with no household
 * sees the labelled sky, asks to join, an owner approves, and the newcomer's
 * next visit is a member's home. No interception — every step is the real
 * pipe.
 *
 * §15-2g moved the owner's decision OFF the administration screen: join
 * requests live in household management only, and administration no longer
 * draws them. This test looks at both screens while the request waits: the
 * owner's household shows it, administration does not. The approval itself
 * still drives the API that household management calls (GET
 * /api/join-requests, POST /api/join-requests/{id}) from the owner's own
 * signed-in browser.
 */

const HOUSEHOLD = `Harbour House ${Date.now()}`;

/* #730: the member's system is removed when the file is done, from the
   administrator's own session — a hard delete is an instance-admin power, and
   the owner here is an ordinary member. */
const households = householdRegister();
let seeded = false;

async function createHousehold(page: Page, name: string) {
  const created = await page.evaluate(async (householdName) => {
    const session = (await (await fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" })).json()) as { csrfToken: string };
    const householdId = crypto.randomUUID();
    const response = await fetch("/api/workspace/commands", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken },
      body: JSON.stringify({
        type: "household.create",
        household: {
          id: householdId, name: householdName, timezone: "Europe/London", currency: "GBP",
          memberCount: 1, canManage: true, onboardingComplete: true,
          sections: [{ id: crypto.randomUUID(), name: "Home", icon: "home", accent: "sage", visible: true }],
          items: [],
        },
      }),
    });
    if (!response.ok) throw new Error(`household.create failed: ${response.status}`);
    return { id: householdId, name: householdName };
  }, name);
  households.track(created);
  seeded = true;
  return created;
}

/**
 * THE NEWCOMER'S OWN ARRIVAL ON /home, ADRIFT (#840).
 *
 * Before #840 a fresh sign-in with no household anywhere landed on /home
 * directly and drew its own "adrift" labelled sky (home.behaviour.js's own
 * copy of the same sky the arrival draws). Now hooks.server.js sends that
 * exact reader to the arrival at `/` instead. The one road hooks.server.js
 * still leaves open is the carve-out its own comment names: a session whose
 * OWN activeHouseholdId is set -- even to a household since hard-deleted --
 * skips the redirect outright, because household.create only ever writes
 * that field on the session that called it, and a hard delete never clears
 * it back off.
 *
 * So this reader is given a household of their own, the administrator
 * removes it again from underneath them, and only then is `/home` asked
 * for. Their real membership set is empty either way, which is what
 * "adrift" is a picture of -- the throwaway household never survives long
 * enough to appear in anyone's sky.
 */
async function arriveAdrift(page: Page, browser: Browser, account: string) {
  await signIn(page, { account });
  const household = await createHousehold(page, `${account} throwaway ${Date.now()}`);

  const adminContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const adminPage = await adminContext.newPage();
  try {
    /* #1080: the hard delete below is an instance-admin power. */
    await signIn(adminPage);
    await cleanupHousehold(adminPage, await sessionHeaders(adminPage), household.id, household.name);
  } finally {
    await adminContext.close();
  }

  /* home draws the sky from its own read of the households */
  const read = answerTo(page, "GET /api/workspace");
  await page.goto("/home");
  await read;
}

/* The owner's decision, as household management makes it (§15-2g): the
 * real listing, then the real decision route, from the owner's own session.
 * Returns the request the server decided so the caller can assert on it. */
async function approveJoinRequest(page: Page, householdName: string, applicant: string) {
  return page.evaluate(async ([household, who]) => {
    const session = (await (await fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" })).json()) as { csrfToken: string };
    const listing = await fetch("/api/join-requests", { credentials: "same-origin", cache: "no-store" });
    if (!listing.ok) throw new Error(`join-requests listing failed: ${listing.status}`);
    const { requests } = (await listing.json()) as {
      requests: { id: string; householdName: string; displayName: string }[];
    };
    const pending = requests.find((one) => one.householdName === household && one.displayName === who);
    if (!pending) {
      throw new Error(`no pending request from ${who} for ${household}; saw ${JSON.stringify(requests)}`);
    }
    const decision = await fetch(`/api/join-requests/${pending.id}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken },
      body: JSON.stringify({ action: "approve" }),
    });
    if (!decision.ok) throw new Error(`approve failed: ${decision.status}`);
    return (await decision.json()) as { request: { status: string; householdId: string } };
  }, [householdName, applicant] as const);
}

test.describe.configure({ mode: "serial" });

test.afterAll(async ({ browser }) => {
  if (!seeded) return;
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  try {
    /* #1080: the sweep's hard delete is an instance-admin power. */
    await signIn(page);
    await households.sweep(page);
  } finally {
    await context.close();
  }
});

test("a newcomer sees the labelled sky, asks, is approved, and enters the system", async ({ page, browser }) => {
  test.skip(test.info().project.name.startsWith("mobile"), "the journey is asserted on the desk dialect");
  test.setTimeout(120_000);

  /* An admin never sees the empty sky (they see everything, §11), so the
     administrator claims the instance here and everyone below is ordinary.
     Since ADR-0022 that is the claim code from the stack's own log, not a
     race for the first sign-in. */
  await claimInstanceAsAdministrator(browser);

  /* The member owns a household for the newcomer to ask into. */
  const ownerContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const ownerPage = await ownerContext.newPage();
  await signIn(ownerPage, { account: workerAccount("member") });
  const { id: householdId } = await createHousehold(ownerPage, HOUSEHOLD);

  /* The newcomer: no membership, so the sky is labels — no dial, no manifest. */
  await arriveAdrift(page, browser, workerAccount("outsider"));
  await expect(page.getByRole("heading", { name: "you’re adrift" })).toBeVisible();
  await expect(page.locator(".dialwrap")).toHaveCount(0);
  /* The server sends the words above; the labels are drawn once the page's
     own read of the households is back, and home says so when they are. */
  await homeIsLive(page);
  const target = page.locator(".minisys", { hasText: HOUSEHOLD.toUpperCase() });
  await expect(target).toBeVisible();

  /* The label is the surface; the question is the dialogue. */
  await target.click();
  await expect(page.getByRole("heading", { name: `Request to join ${HOUSEHOLD} system?` })).toBeVisible();
  /* Home reads the households again, once the ask is answered, before it
     draws the waiting mark. */
  const filed = answerTo(page, `POST /api/households/${householdId}/join-requests`);
  const readAgain = answerTo(page, "GET /api/workspace");
  await page.locator(".askcard").getByRole("button", { name: "request to join" }).click();
  await filed;
  await readAgain;
  await expect(target.locator("text=ASKED TO JOIN · WAITING")).toBeVisible();

  /* Asking again does nothing — the pending state absorbs the tap. */
  await target.click();
  await expect(page.getByRole("heading", { name: /Request to join/ })).toHaveCount(0);

  /* While the request waits, the owner's household shows it. This is what
     Orbit draws for a request, so the same three looks finding nothing on
     administration below is a real absence. */
  const requestOn = (screen: Page) => [
    screen.locator(".joinreq"),
    screen.getByText(/asks to join/i),
    screen.getByRole("button", { name: /^(approve|decline)$/i }),
  ];
  /* The screen is drawn once all of these are back (readHouseholdScreen in
     web/src/lib/data/workspace.js), and it draws a join-requests read that
     failed as nobody waiting, so each must be a success. */
  const householdReads = [
    "/api/workspace", "/api/auth/session", "/api/join-requests",
    `/api/households/${householdId}/members`, `/api/households/${householdId}/invitations`,
  ].map((path) => answerTo(ownerPage, `GET ${path}`));
  await ownerPage.goto(`/household/${householdId}`);
  for (const read of householdReads) await read;
  await expect(ownerPage.locator(".joinreq", { hasText: workerAccount("outsider") })).toBeVisible();
  for (const drawn of requestOn(ownerPage)) await expect(drawn.first()).toBeVisible();

  /* And administration honours §15-2g: no join-request UI on it at all.
     Since #1440 the screen is the instance administrator's alone, so the
     member who owns the household is refused it, and the administrator is
     the one who looks. */
  expect((await ownerPage.goto("/administration"))?.status()).toBe(404);
  const adminContext = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const adminPage = await adminContext.newPage();
    const asked: string[] = [];
    adminPage.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/join-requests")) asked.push(request.url());
    });
    await signIn(adminPage, { returnTo: "/administration" });
    /* The sign-in has already opened administration once: leave it, so that
       only the visit below can ask for what is awaited here. */
    await adminPage.goto("about:blank");
    /* People and Systems are drawn together, once every read of the screen is
       back (readAdminScreen in web/src/lib/data/workspace.js): the households
       and the accounts, then, asked for last, each household's roster. */
    const rosters = new Map<string, number>();
    adminPage.on("response", (response) => {
      const id = /^\/api\/households\/([^/]+)\/members$/u.exec(new URL(response.url()).pathname)?.[1];
      if (id) rosters.set(id, response.status());
    });
    const systems = answerTo(adminPage, "GET /api/workspace");
    const accounts = answerTo(adminPage, "GET /api/admin/users");
    await adminPage.goto("/administration");
    const { workspace } = (await (await systems).json()) as { workspace: { households: { id: string; importInProgress?: boolean }[] } };
    await accounts;
    const unanswered = () => workspace.households
      .filter((one) => !one.importInProgress && !rosters.has(one.id))
      .map((one) => `GET /api/households/${one.id}/members`);
    await expect.poll(unanswered, { message: "rosters administration still has no answer for", timeout: 60_000 }).toEqual([]);
    expect(rosters.get(householdId), "the answer to the household's own roster").toBe(200);
    await expect(adminPage.getByRole("heading", { name: "Administration", level: 1 })).toBeVisible();
    /* People, the section a desk opens on, then Systems, where a request to
       join one would be: each has rendered, so the absence is a real one */
    await expect(adminPage.getByRole("heading", { name: "People", level: 2 })).toBeVisible();
    for (const drawn of requestOn(adminPage)) await expect(drawn).toHaveCount(0);
    await adminPage.getByRole("navigation", { name: "Administration" }).getByRole("button", { name: /^Systems/ }).click();
    await expect(adminPage.getByRole("heading", { name: "Systems", level: 2 })).toBeVisible();
    for (const drawn of requestOn(adminPage)) await expect(drawn).toHaveCount(0);
    expect(asked, "administration asked for the join requests").toEqual([]);
  } finally {
    await adminContext.close();
  }

  /* The owner approves, by the routes household management calls. */
  const decided = await approveJoinRequest(ownerPage, HOUSEHOLD, workerAccount("outsider"));
  expect(decided.request.status).toBe("approved");

  /* The newcomer's next visit is a member's home: the dial exists now, drawn
     from this visit's own read of the households. */
  const memberRead = answerTo(page, "GET /api/workspace");
  await page.goto("/home");
  await memberRead;
  await expect(page.locator(".dialwrap")).toBeVisible();
  await expect(page.getByRole("heading", { name: "you’re adrift" })).toHaveCount(0);
  await expect(page.locator("#dial-name")).toHaveText(HOUSEHOLD);

  await ownerContext.close();
});
