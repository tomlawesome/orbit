<script>
  /* How Orbit sends: through the mailbox's own account, or another one. */
  import ActForm from "./ActForm.svelte";
  import Field from "./Field.svelte";
  import Seg from "./Seg.svelte";
  import { useScreen } from "./screen.svelte.js";
  import { mailboxSubmissionHost } from "./words.js";

  /** @type {{ onsubmit: () => unknown }} */
  let { onsubmit } = $props();
  const s = useScreen();
  const mailbox = $derived(s.view?.mailbox?.configured ? s.view.mailbox : null);
  const account = $derived(s.draft.via === "account");
  /** The usual port follows the security picked, unless another was typed. @param {string} security */
  const pickSecurity = (security) => {
    const usual = /** @type {Record<string, number>} */ ({ starttls: 587, implicit_tls: 465 });
    if (Number(s.draft.port) === usual[s.draft.security]) s.draft.port = usual[security];
    s.draft.security = security;
  };
</script>

<ActForm id="sending" go="check and save" going="checking…" {onsubmit}>
  <Seg label="Send through" value={s.draft.via} onpick={(via) => { s.draft.via = via; }} choices={[["mailbox", "The mailbox’s account", !mailbox], ["account", "Another account"]]} />
  {#if account}
    <div class="ad-two">
      <Field label="Mail server" bind:value={s.draft.host} placeholder="smtp.example.com" autocomplete="off" autocapitalize="none" spellcheck="false" required />
      <Field label="Port" type="number" min="1" max="65535" bind:value={s.draft.port} required />
    </div>
    <Seg label="Security" value={s.draft.security} onpick={pickSecurity} choices={[["starttls", "STARTTLS"], ["implicit_tls", "TLS"]]} />
    <div class="ad-two">
      <Field label="User name" bind:value={s.draft.user} autocomplete="off" autocapitalize="none" spellcheck="false" required />
      <Field label="Password" type="password" bind:value={s.draft.password} autocomplete="new-password" required />
    </div>
  {:else if mailbox}
    <p>Signs in to {mailboxSubmissionHost(mailbox)} as {mailbox.accountUser}, with the mailbox’s password.</p>
  {/if}
  <div class="ad-two">
    <Field label="Sender name" maxlength="80" bind:value={s.draft.senderName} required />
    <Field label="Sender address" type="email" bind:value={s.draft.senderAddress} required />
  </div>
  <p class="ad-small">Orbit signs in to check before anything is saved.{account ? " The password is stored encrypted and never shown again." : ""}</p>
</ActForm>
