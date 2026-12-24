// @vitest-environment happy-dom
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { fixtureApi, jsonResponse } from "../support/fixture-api.mjs";
import { createPageLoader, web } from "../support/svelte-page.mjs";

/*
 * #1959: the setup-link band after a refusal, for an administrator with NO
 * password. The step-up proof pays for one POST to the setup-link route; once
 * that POST is refused, the page must not go on believing it holds a proof.
 * `issueSetupLink` takes a `refused` option, called on any refusal; what the
 * screen does with it is administration-step-up-2131.test.mjs.
 */

vi.mock("$lib/backdrops/station.js", () => ({ mountStation: () => () => {} }));

const PAGE = "routes/administration/+page.svelte";
const ACTS = join(web, "src/routes/administration/acts.svelte.js");
const GONE_WORDS = "That person is no longer in Orbit";
const SETUP_LINK = "POST /api/admin/users/*/setup-link";
const REFUSED = () => jsonResponse({ error: { code: "user_not_found", message: GONE_WORDS } }, 404);

describe("issueSetupLink's refused option (#1959)", () => {
  const loader = createPageLoader("setup-link-refused-1959", {
    stub: (file) => /\/lib\/Chrome\.svelte$/.test(file),
  });
  beforeAll(() => loader.setup(PAGE));
  afterAll(() => loader.teardown());
  afterEach(() => vi.unstubAllGlobals());

  /** @param {boolean} refuse */
  async function issue(refuse) {
    const api = fixtureApi({
      [SETUP_LINK]: () => (refuse ? REFUSED() : { sentTo: "emma@harlow.example", expiresAt: "2026-12-01T09:00:00.000Z", sendError: null }),
    });
    vi.stubGlobal("fetch", api.fetch);
    // chunk-inputs: web/src/routes/administration/acts.svelte.js
    const { issueSetupLink } = await import(/* @vite-ignore */ pathToFileURL(await loader.build(ACTS)).href);
    const card = { busy: false, problem: null };
    const refused = vi.fn();
    const landed = vi.fn();
    await issueSetupLink("u-emma", 7, "", { card, actorHasPassword: false, landed, refused });
    return { refused, landed, card };
  }

  it("calls refused when the server refuses, and not landed", async () => {
    const { refused, landed } = await issue(true);
    expect(refused, "refused was called once").toHaveBeenCalledTimes(1);
    expect(landed).not.toHaveBeenCalled();
  });

  it("does not call refused when the link goes", async () => {
    const { refused, landed } = await issue(false);
    expect(landed).toHaveBeenCalledTimes(1);
    expect(refused).not.toHaveBeenCalled();
  });
});
