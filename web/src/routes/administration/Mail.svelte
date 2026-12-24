<script>
  /*
   * Mail coming in and mail going out. Each half says how it is in one line,
   * with what is needed day to day under it and the rest folded away.
   */
  import { DONE_UNREAD } from "$lib/data/landed.js";
  import { agoLong, plural } from "$lib/format.js";
  import Act from "./Act.svelte";
  import ActForm from "./ActForm.svelte";
  import Field from "./Field.svelte";
  import Fold from "./Fold.svelte";
  import MailboxForm from "./MailboxForm.svelte";
  import NotRead from "./NotRead.svelte";
  import Said from "./Said.svelte";
  import SendingForm from "./SendingForm.svelte";
  import Setting from "./Setting.svelte";
  import SizeForm from "./SizeForm.svelte";
  import Sure from "./Sure.svelte";
  import { commandMail, runMailTest, saveSending, setMailLimit } from "./acts.svelte.js";
  import { collectingStopped, sendingStopped, sentence, spoken } from "./problems.js";
  import { useScreen } from "./screen.svelte.js";
  import {
    ALIAS_GRACE_DAYS, SENDING_HOW_HREF, blankMailDraft, blankSendDraft, dayLong, failedHalvesOf, fetchNowRefusal, fetchNowWords,
    firstName, mailDraftOf, mailboxSubmissionHost, megabytes, plainly, probeWords, securityWord, sendDraftOf, testVerdict,
  } from "./words.js";

  const s = useScreen();
  const view = $derived(/** @type {import("./words.js").AdminView} */ (s.view));
  const mailbox = $derived(view.mailbox);
  const sending = $derived(view.sending);
  const collecting = $derived(collectingStopped(view));
  const stopped = $derived(sendingStopped(view));

  /** @type {Record<string, string>} */
  const REFUSED = {
    smtp_rejected: "refused the sign-in", imap_rejected: "refused the sign-in",
    smtp_unavailable: "couldn’t be reached", imap_unavailable: "couldn’t be reached", provider_unavailable: "couldn’t be reached",
  };
  /** Why the server's check failed, as a sentence. @param {string} outcome */
  const refusedWhy = (outcome) => (REFUSED[outcome] ? `The mail server ${REFUSED[outcome]}.` : `${spoken(testVerdict(outcome).reason || plainly(outcome))}.`);

  /** What a refused save leaves in its form: why, and all that was typed but the password. @param {string} id @param {import("./screen.svelte.js").ActCard} on @param {string} [password] */
  const refuse = (id, on, password = "password") => {
    if (on.outcome && on.outcome !== "verified") on.problem = `${refusedWhy(on.outcome)} Nothing was saved.`;
    if (on.problem && on.problem !== DONE_UNREAD && s.form === id) s.draft[password] = "";
  };

  /* ── the mailbox ─────────────────────────────────────────────────────── */

  /**
   * One mailbox command. Its result is said under the button it came from; a
   * check that fails keeps its form open with what was typed.
   * @param {string} id @param {string} place @param {Record<string, unknown>} command @param {(card: import("./screen.svelte.js").ActCard) => { text: string, bad?: boolean } | null} words
   */
  const command = (id, place, command, words) => s.run(id, place, async (on, _say, _quiet, put) => {
    const typed = s.form === id;
    await commandMail(id, command, {
      card: /** @type {any} */ (on), reread: s.reread,
      landed: (closes) => {
        if (closes) s.close(id);
        const said = words(on);
        if (said && (closes || !typed)) put({ bad: false, ...said });
      },
    });
    if (typed) refuse(id, on, id === "mbpw" ? "mailboxPassword" : "password");
  });
  const version = () => ({ expectedVersion: mailbox?.version ?? null });

  const openMailbox = () => s.open("mailbox", { ...(mailbox?.configured ? mailDraftOf(mailbox) : { ...blankMailDraft(), providerProfile: "mailcow" }) }, "mailbox");
  const saveMailbox = () => {
    const { host, port, accountUser, mailbox: folder, tlsServerName, providerProfile, trustedRecipientHeader, pollSeconds, password } = s.draft;
    return command("mailbox", "mailbox", {
      action: "set", ...version(), host: host.trim(), port: Number(port), accountUser: accountUser.trim(), mailbox: folder, tlsServerName,
      providerProfile, trustedRecipientHeader, pollSeconds: Number(pollSeconds), password,
    }, () => ({ text: "Orbit signed in, and the mailbox is saved." }));
  };
  const fetchRefusal = $derived(fetchNowRefusal(mailbox));
  const fetchNow = () => (fetchRefusal ? undefined : command("fetch", "fetch", { action: "fetch_now" }, (card) => ({
    text: `${spoken(fetchNowWords(card.outcome ?? "", card.fetched))}.`, bad: !["", "checked", "verified", "fetched", "already_running"].includes(card.outcome ?? ""),
  })));
  const pause = () => command("pause", "pause", { action: "disable", ...version() }, () => ({ text: "Collecting is paused." }));
  const resume = () => {
    delete s.said.pause;
    return command("resume", "mailbox", { action: "enable", ...version() }, () => ({ text: "Collecting again." }));
  };
  const probe = () => command("probe", "probe", { action: "probe" }, (card) => (card.outcome === "verified" || card.outcome === "delivered"
    ? { text: "Forwarded mail finds the right system." } : { text: card.outcome === "not_delivered" && mailbox?.providerProfile !== "mailcow" ? "The test message didn’t arrive."
      : `${spoken(probeWords(card.outcome ?? "", mailbox?.providerProfile))}.`, bad: true }));
  const newPassword = () => command("mbpw", "mbpw", { action: "rotate", ...version(), password: s.draft.mailboxPassword }, () => ({ text: "Orbit signed in, and the new password is saved." }));
  const newAddresses = () => {
    const graceDays = Number(s.draft.days);
    return command("rot", "rot", { action: "rotate_alias_key", ...version(), graceDays }, () => ({
      text: `Every system has a new address. The old ones ${graceDays ? `keep working for ${plural(graceDays, "day")}` : "have stopped working"}.`,
    }));
  };
  const removePassword = () => command("rm", "rm", { action: "remove", ...version() }, () => ({ text: "The mailbox password is removed." }));

  /** @param {string | number | null | undefined} value */
  const pollWords = (value) => (Number(value) % 60 === 0 ? plural(Number(value) / 60, "minute") : plural(Number(value), "second"));

  /* ── the tests ───────────────────────────────────────────────────────── */

  /** @param {"mailbox" | "relay"} which @param {string} place */
  const test = (which, place) => s.run(`test-${which}`, place, async (on, _say, _quiet, put) => {
    const result = await runMailTest(which, { card: /** @type {any} */ (on), reread: s.reread });
    if (on.problem || !result) return;
    const { tone, reason } = testVerdict(result);
    /* Another test is out, so this one never ran and proves nothing. */
    if (tone === "up") {
      put({ text: `${spoken(reason)}.`, bad: false });
      return;
    }
    const good = tone === "ok";
    put({ text: good ? "The test passed just now." : `The test failed just now. ${refusedWhy(result)}`, bad: !good });
  });
  const DAY = 86_400_000;
  /** How long ago within a day, else the day. @param {string} at */
  const lately = (at) => (Date.parse(view.now) - Date.parse(at) < DAY ? agoLong(at, view.now) : dayLong(at));
  /** When a test was last made, and how it went. @param {"mailbox" | "relay"} which */
  const lastTest = (which) => {
    const last = view.operations?.mailProbes?.[which];
    if (!last) return "never";
    return `${testVerdict(last.result).tone === "over" ? "failed" : "passed"}, ${lately(last.at)}`;
  };

  /* ── sending ─────────────────────────────────────────────────────────── */

  const openSending = () => s.open("sending", sending?.via ? sendDraftOf(sending) : blankSendDraft(mailbox?.configured ? mailbox : null), "sending");
  const save = () => s.run("sending", "sending", async (on, say) => {
    const { via, host, port, security, user, password, senderName, senderAddress } = s.draft;
    await saveSending({
      action: "set", expectedVersion: sending?.version ?? null, via, senderName, senderAddress,
      ...(via === "account" ? { host: host.trim(), port: Number(port), security, user, password } : {}),
    }, {
      card: /** @type {any} */ (on), reread: s.reread, landed: (closes) => { if (closes) s.close("sending"); }, shown: (value) => s.show("sending", value, "sending"), wake: say,
    });
    refuse("sending", on);
  });
  /** Somebody has set sending up, even if it can't send now: its password may be gone. */
  const chosen = $derived(Boolean(sending?.via));
  const skipped = $derived(view.operations?.mailSending?.importSkipped ?? null);

  /* Beside what else the mailbox's details hold, or on its own while there are none or it can't be read: that is never said inside a fold. */
  const apart = $derived(view.failed.mailLimit || view.failed.relay || mailbox?.configured === false);

  /** When the mailbox was last verified: the time kept is the last good one's, never a failure's. @param {{ verifiedAt: string | null, verificationState: string }} box */
  const verified = ({ verifiedAt, verificationState }) => {
    const on = verifiedAt && lately(verifiedAt);
    if (verificationState === "failed") return on ? `failed, last worked ${on}` : "failed";
    return on ? `${on}, worked` : "never";
  };

  /** The rows a build without a live mailbox still says of itself. */
  const known = $derived(/** @type {Record<string, string>} */ (Object.fromEntries((view.relay ?? []).map(([label, value]) => [label, value]))));
  const round = $derived(known["address generation"]?.replace(" · ", ", "));
  const kept = $derived(known["unreviewed arrivals"]?.replace(/^burn up after /, ""));
</script>

<section class="ad-card ad-panel" aria-labelledby="ad-section">
  {#snippet kv(name = "", value = "")}
    <div class="ad-kv"><span>{name}</span><b>{value}</b></div>
  {/snippet}

  {#snippet largest()}
    {#if view.failed.mailLimit}
      <NotRead name="Largest message" what="the size limit for mail" />
    {:else if view.mailLimit}
      {@const limit = view.mailLimit}
      <Setting id="maillimit" name="Largest message" label="change largest message" value={megabytes(limit.maxBytes)}
               what={limit.overrideBytes === null ? "The default" : `Set by an admin. The default is ${megabytes(limit.defaultBytes)}.`}
               draft={() => ({ size: Math.round(limit.maxBytes / 1048576) })}>
        <SizeForm id="maillimit" key="mailLimit" label="Largest message, in MB" {limit} set={setMailLimit}
                  more="A bigger message is refused, and the mail inbox says so. Documents already kept are unaffected." />
      </Setting>
      <Said place="maillimit" />
    {/if}
  {/snippet}

  <div class="ad-head"><h2 id="ad-section" tabindex="-1">Mail</h2></div>

  <div class="ad-block">
    <h3>Mailbox</h3>
    {#if view.failed.relay}
      <NotRead name="Mailbox" what="the mailbox settings" />
    {:else if s.form === "mailbox"}
      <MailboxForm onsubmit={saveMailbox} />
    {:else if mailbox && !mailbox.configured}
      <p class="ad-say"><span class="ad-dot ad-off"></span><span>Not set up. Orbit can’t take in forwarded mail yet.</span></p>
      <div class="ad-btns"><button class="ad-btn ad-main" id="ad-act-mailbox" type="button" onclick={openMailbox}>set up the mailbox</button></div>
      <Said place="mailbox" />
    {:else if mailbox}
      <p class="ad-say">
        {#if !mailbox.hasPassword}
          <span class="ad-dot ad-warn"></span><span>Not collecting. The mailbox has no password.</span>
        {:else if mailbox.health?.credentialLocked}
          <span class="ad-dot ad-bad"></span><span>Not collecting. The mailbox password can’t be opened.</span>
        {:else if !mailbox.enabled}
          <span class="ad-dot ad-warn"></span><span>Paused. Mail is waiting in the mailbox.</span>
        {:else if collecting}
          <span class="ad-dot ad-bad"></span><span>{collecting.at ? `Stopped ${collecting.at.on}.` : "Not collecting."} {collecting.why}</span>
        {:else}
          <span class="ad-dot"></span><span>Collecting from {mailbox.accountUser}.{mailbox.health?.checkedAt ? ` Last checked ${agoLong(mailbox.health.checkedAt, view.now)}.` : ""}</span>
        {/if}
      </p>
      <div class="ad-btns">
        {#if mailbox.hasPassword && !mailbox.enabled}
          <button class="ad-btn ad-main" type="button" aria-busy={s.busy("resume")} onclick={resume}>resume</button>
        {/if}
        {#if mailbox.hasPassword}
          <button class="ad-btn" type="button" aria-busy={s.busy("test-mailbox")} onclick={() => test("mailbox", "mailbox")}>{s.busy("test-mailbox") ? "checking…" : "test this mailbox"}</button>
        {/if}
        <button class="ad-btn" class:ad-main={!mailbox.hasPassword || Boolean(collecting)} id="ad-act-mailbox" type="button" onclick={openMailbox}>{mailbox.hasPassword ? "change mailbox…" : "set up the mailbox"}</button>
      </div>
      <Said place="mailbox" />
      <Fold id="mbmore" name="More for the mailbox">
        <div class="ad-acts">
          <Act id="fetch" name="Fetch now" what={s.busy("fetch") ? "Fetching…" : fetchRefusal ? sentence(fetchRefusal) : "Look for new mail without waiting for the next check"} onclick={fetchNow} />
          <Said place="fetch" />
          {#if mailbox.enabled}<Act id="pause" name="Pause collecting" what="Mail waits in the mailbox until you resume" onclick={pause} />{/if}
          <Said place="pause" />
          {#if mailbox.hasPassword}
            {#if s.form === "mbpw"}
              <ActForm id="mbpw" go="check and save" going="checking…" intro="Orbit signs in with it once before saving." onsubmit={newPassword}>
                <Field label="New mailbox password" type="password" bind:value={s.draft.mailboxPassword} autocomplete="new-password" required />
              </ActForm>
            {:else}
              <Act id="mbpw" name="Change the mailbox password" what="When the mail provider’s password has changed" onclick={() => s.open("mbpw", { mailboxPassword: "" }, "mbpw")} />
            {/if}
          {/if}
          <Said place="mbpw" />
          <Act id="probe" name="Run the setup check" what={s.busy("probe") ? "Checking…" : "Tests that forwarded mail finds the right system"} onclick={probe} />
          <Said place="probe" />
          {#if failedHalvesOf(mailbox.health).length}
            <p class="ad-say ad-res"><span class="ad-dot ad-bad"></span><span>{failedHalvesOf(mailbox.health).map(sentence).join(". ")}. The server log says why.</span></p>
          {/if}
          {#if s.form === "rot"}
            <Sure id="rot" question="Give every system a new address?" go="change every address" onsubmit={newAddresses}
                  what="Everyone has to update where they forward from. The old addresses keep working for the days you choose. Use 0 if one has leaked.">
              <Field label="Keep the old ones working for, in days" type="number" min="0" max="90" step="1" bind:value={s.draft.days} required />
            </Sure>
          {:else}
            <Act id="rot" risk name="Change every system’s address" what="If one has leaked, or gets junk mail" onclick={() => s.open("rot", { days: ALIAS_GRACE_DAYS }, "rot")} />
          {/if}
          <Said place="rot" />
          {#if mailbox.hasPassword}
            {#if s.form === "rm"}
              <Sure id="rm" question="Remove the mailbox password?" what="Orbit stops collecting mail until you set it up again." go="remove it" onsubmit={removePassword} />
            {:else}
              <Act id="rm" risk name="Remove the mailbox password" what="Stops collecting until you set it up again" onclick={() => s.open("rm", {}, "rm")} />
            {/if}
          {/if}
          <Said place="rm" />
        </div>
      </Fold>
      <Fold id="mbdet" name="Connection details">
        {@render kv("Collection domain", known["collection domain"] ?? "not set")}
        {#if mailbox.aliasPattern}{@render kv("Addresses look like", mailbox.aliasPattern)}{/if}
        {@render kv("Server", `${mailbox.host}, port ${mailbox.port}`)}
        {@render kv("Certificate name", mailbox.tlsServerName || mailbox.host)}
        {@render kv("Provider", mailbox.providerProfile)}
        {@render kv("Checks every", pollWords(mailbox.pollSeconds))}
        {@render kv("Mail recognised by", mailbox.trustedRecipientHeader)}
        {@render kv("Password set by", mailbox.hasPassword && mailbox.credentialSetAt ? `${mailbox.credentialSetBy ? `${firstName(mailbox.credentialSetBy)}, ` : ""}${dayLong(mailbox.credentialSetAt)}` : "not set")}
        {#if round}{@render kv("Address round", round)}{/if}
        {#if kept}{@render kv("Unreviewed mail is kept", kept)}{/if}
        {@render kv("Last verified", verified(mailbox))}
        {@render kv("Last test", lastTest("mailbox"))}
        {#if !apart}{@render largest()}{/if}
      </Fold>
    {:else}
      <!-- No live mailbox to act on: what the build says of itself, and nothing to press. -->
      <p class="ad-say"><span class="ad-dot"></span><span>Collecting at {known["collection domain"]}.</span></p>
      <Fold id="mbdet" name="Connection details">
        {#if round}{@render kv("Address round", round)}{/if}
        {#if kept}{@render kv("Unreviewed mail is kept", kept)}{/if}
        {#if !apart}{@render largest()}{/if}
      </Fold>
    {/if}
    {#if apart}{@render largest()}{/if}
  </div>

  <div class="ad-block">
    <h3>Sending</h3>
    {#if view.failed.sending}
      <NotRead name="Sending" what="the sending settings" />
    {:else if s.form === "sending"}
      <SendingForm onsubmit={save} />
      <Said place="sending" />
    {:else if sending}
      <p class="ad-say">
        {#if !sending.configured}<span class="ad-dot ad-off"></span><span>Not set up. Orbit can’t send invites, reminders or address checks yet.</span>
        {:else if stopped}<span class="ad-dot ad-bad"></span><span>Stopped {stopped.at?.on}. {stopped.why}</span>
        {:else}<span class="ad-dot"></span><span>Sending as {sending.senderAddress || sending.sendsAs}. {sending.lastSent ? `Last sent ${agoLong(sending.lastSent.at, view.now)}` : "Nothing sent yet"}.</span>{/if}
      </p>
      {#if skipped && !sending.configured}
        <p class="ad-say"><span class="ad-dot ad-warn"></span><span>The SMTP lines in .env-orbit couldn’t be copied: {skipped.reason === "key_unavailable" ? "the encryption key couldn’t be read" : "they are incomplete or unusable"}. Set sending up here. <a class="ad-inline" href={SENDING_HOW_HREF} target="_blank" rel="noopener noreferrer">How ↗</a></span></p>
      {/if}
      {#if sending.configured && sending.source === "imported"}
        <p class="ad-say"><span class="ad-dot ad-off"></span><span>These settings were copied from .env-orbit{sending.setAt ? ` on ${dayLong(sending.setAt)}` : ""}. The SMTP lines in that file can go now. <a class="ad-inline" href={SENDING_HOW_HREF.replace("#outgoing-mail", "#moving-off-the-smtp-lines")} target="_blank" rel="noopener noreferrer">How ↗</a></span></p>
      {/if}
      <div class="ad-btns">
        {#if chosen}<button class="ad-btn" type="button" aria-busy={s.busy("test-relay")} onclick={() => test("relay", "sending")}>{s.busy("test-relay") ? "checking…" : "test outgoing mail"}</button>{/if}
        <button class="ad-btn" class:ad-main={sending.configured ? stopped : mailbox?.configured || view.failed.relay} id="ad-act-sending" type="button" onclick={openSending}>{sending.configured ? "change sending…" : "set up sending"}</button>
      </div>
      <Said place="sending" />
      {#if chosen}<Fold id="snddet" name="Connection details">
        {@render kv("Sends as", [sending.senderName, sending.senderAddress].filter(Boolean).join(", ") || String(sending.sendsAs ?? ""))}
        {@render kv("Through", sending.via === "account" ? "another account" : "the mailbox account")}
        {@render kv("Server", sending.via === "mailbox" && mailbox?.host ? `${mailboxSubmissionHost(mailbox)}, port 587` : sending.host ? `${sending.host}, port ${sending.port}` : "not set")}
        {@render kv("Connection security", sending.via === "account" ? securityWord(sending.security) : "STARTTLS")}
        {#if sending.via === "account" && sending.user}{@render kv("User name", sending.user)}{/if}
        {@render kv("Password", sending.password === "mailbox" ? "the mailbox’s" : sending.credentialSetBy && sending.credentialSetAt ? `set by ${firstName(sending.credentialSetBy)}, ${dayLong(sending.credentialSetAt)}` : sending.password ? "set" : "not set")}
        {@render kv("Last sent", sending.lastSent ? `${sending.lastSent.what}, ${lately(sending.lastSent.at)}` : "never")}
        {@render kv("Last test", lastTest("relay"))}
      </Fold>{/if}
    {:else}
      <p class="ad-say"><span class="ad-dot"></span><span>{sentence(known["outbound reminders"] ?? "not known")}.</span></p>
    {/if}
  </div>
</section>
