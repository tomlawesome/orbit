<script>
  /*
   * The mailbox Orbit collects from. Its password is typed here, sent once and
   * never read back; the server signs in with it before keeping anything.
   */
  import ActForm from "./ActForm.svelte";
  import Field from "./Field.svelte";
  import Fold from "./Fold.svelte";
  import Seg from "./Seg.svelte";
  import { useScreen } from "./screen.svelte.js";

  /** @type {{ onsubmit: () => unknown }} */
  let { onsubmit } = $props();
  const s = useScreen();
  const GMAIL = "imap.gmail.com";
  /** Gmail has one server, the same for everybody. @param {string} profile */
  const pick = (profile) => {
    if (profile === "gmail") s.draft.host = GMAIL;
    else if (s.draft.host === GMAIL) s.draft.host = "";
    s.draft.providerProfile = profile;
  };
</script>

<ActForm id="mailbox" go="check and save" going="checking…" {onsubmit}
         intro="The mailbox Orbit collects forwarded mail from. Each system gets its own address in it, made with a plus sign, so the provider has to deliver plus addresses.">
  <Seg label="Mail provider" value={s.draft.providerProfile} onpick={pick} choices={[["mailcow", "Mailcow"], ["gmail", "Gmail"], ["other", "Something else"]]} />
  <div class="ad-two">
    <Field label="Its address" bind:value={s.draft.accountUser} placeholder="orbit@example.com" autocomplete="off" autocapitalize="none" spellcheck="false" required />
    <Field label="Its password" type="password" bind:value={s.draft.password} autocomplete="new-password" required />
  </div>
  <Field label="Mail server" bind:value={s.draft.host} placeholder="mail.example.com" autocomplete="off" autocapitalize="none" spellcheck="false" required />
  <Fold id="mbadv" name="More settings, already filled in">
    <div class="ad-more">
      <div class="ad-two">
        <Field label="Port" type="number" min="1" max="65535" bind:value={s.draft.port} required />
        <Field label="Folder" bind:value={s.draft.mailbox} required />
      </div>
      <div class="ad-two">
        <Field label="Name on its certificate" bind:value={s.draft.tlsServerName} placeholder="same as the server" autocapitalize="none" spellcheck="false" />
        <Field label="Check every, in seconds" type="number" min="30" max="3600" bind:value={s.draft.pollSeconds} required />
      </div>
      <Field label="Header naming the first recipient" bind:value={s.draft.trustedRecipientHeader} autocapitalize="none" spellcheck="false" required />
    </div>
  </Fold>
  <p class="ad-small">Orbit signs in to check before anything is saved. The password is stored encrypted and never shown again.</p>
</ActForm>
