import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/*
 * #1651: `fetch now` asks for a mailbox check at once. The button, its place
 * and its press are mounted in administration-mail-2131.test.mjs. Source text
 * here: the page and the modules beside it, read together. The wire is
 * `{ action: "fetch_now" }` on /api/admin/mailbox.
 *
 * Words chosen here for the three refusals (the builder keeps them):
 * "a check is already running", "ingest is paused", "no mailbox is set up yet".
 * The success line says only "checked" and points to the mail inbox (#1799
 * L3); the counts and reasons stay in the imap.ingestion log event.
 */
const dir = new URL("../../web/src/routes/administration/", import.meta.url);
const all = readdirSync(dir)
  .filter((name) => /\.(svelte|js)$/u.test(name) && !name.includes("server"))
  .map((name) => readFileSync(new URL(name, dir), "utf8"))
  .join("\n");
const flat = all.replace(/\s+/gu, " ");
const tick = "(?:'|’|&rsquo;|&#39;)";

describe("the fetch now button (#1651)", () => {
  it("has the three refusal reasons in words", () => {
    expect(flat).toMatch(/a check is already running/u);
    expect(flat).toMatch(/ingest is paused/u);
    expect(flat).toMatch(new RegExp(`no mailbox is set up yet|the mailbox isn${tick}t set up yet`, "u"));
  });

  it("says only that the check ran and points to the mail inbox: no counts, no reason labels (#1799 L3)", () => {
    expect(flat).toMatch(/checked · anything new is in the mail inbox/u);
    expect(flat).not.toMatch(/messages? read/u);
    expect(flat).not.toMatch(/receipts? recorded/u);
    for (const reason of ["sender unverified", "unattributed"]) {
      expect(flat, reason).not.toContain(reason);
    }
  });

  it("has no \"another change is in progress\" reason any more (#1651 review 6)", () => {
    expect(flat).not.toMatch(/another change is in progress/u);
  });

  it("knows from the mailbox view that a check is running at load", () => {
    expect(flat).toMatch(/checkRunning[^;]{0,200}a check is already running|a check is already running[^;]{0,200}checkRunning/u);
  });

  it("a press in flight is \"fetching…\", not a refusal", () => {
    expect(flat).toMatch(/fetching(?:…|&hellip;|\.\.\.)/u);
    expect(flat).not.toMatch(/busy === ["']fetch["'] \? ["']a check is already running["']/u);
  });

  it("says \"not checked\" with a plain reason when the check skipped its work", () => {
    expect(flat).toMatch(/not checked/u);
    expect(flat).toMatch(new RegExp(`the (?:encryption )?key isn${tick}t available|the key is not available`, "u"));
    expect(flat).toMatch(/DKIM DNS servers? setting (?:is|looks) (?:malformed|invalid)|MAIL_IN_DKIM_DNS_SERVERS (?:is|looks) (?:malformed|invalid)/u);
  });

  it("says the mailbox password can't be opened when the credential is locked", () => {
    expect(flat).toMatch(new RegExp(`the mailbox password can${tick}t be opened`, "u"));
    expect(flat).toMatch(/credential_locked/u);
  });

  it("goes through /api/admin/mailbox with the fetch_now action", () => {
    const workspace = readFileSync(new URL("../../web/src/lib/data/workspace.js", import.meta.url), "utf8");
    expect(`${all}\n${workspace}`).toMatch(/["'`]\/api\/admin\/mailbox["'`]/u);
    expect(all).toMatch(/action:\s*["'`]fetch_now["'`]/u);
  });
});
