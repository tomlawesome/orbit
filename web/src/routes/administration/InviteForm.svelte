<script>
  /* Invites somebody new: they are made here and emailed a link to finish. */
  import ActForm from "./ActForm.svelte";
  import Field from "./Field.svelte";
  import Password from "./Password.svelte";
  import { inviteLocalUser } from "./acts.svelte.js";
  import { useScreen } from "./screen.svelte.js";
  import { SETUP_LINK_DAYS } from "./words.js";

  const s = useScreen();
  const unsent = $derived(Boolean(s.view?.sending && !s.view.sending.configured));

  const send = () => {
    const { email, displayName, expiresInDays, password } = s.draft;
    const local = { email, displayName, expiresInDays };
    return s.send("local_user_create", "invite", "invite", { local }, (card, _say, quiet, put) => inviteLocalUser(local, password, {
      card, actorHasPassword: s.actorHasPassword, reread: s.reread, wake: quiet,
      landed: (answer) => {
        s.close("invite");
        put(s.deliveryOf({ id: answer.userId ?? "", displayName, email }, answer));
      },
    }));
  };
</script>

<ActForm id="invite" go="send the invite" going="sending…" onsubmit={send} intro={unsent ? "" : "They get an email with a link to set up their account."}>
  {#if unsent}
    <p class="ad-tellit"><span class="ad-dot ad-warn"></span><span>Sending isn’t set up, so the email won’t go out yet. <button class="ad-link" type="button" onclick={() => s.go("mail")}>Set up mail first</button></span></p>
  {/if}
  <div class="ad-two">
    <Field label="Their email" type="email" bind:value={s.draft.email} placeholder="newcomer@example.com" autocomplete="off" required />
    <Field label="Their name" bind:value={s.draft.displayName} placeholder="What everyone will see" autocomplete="off" required />
  </div>
  <div class="ad-two">
    <Field label="Link works for, in days" type="number" bind:value={s.draft.expiresInDays} min={SETUP_LINK_DAYS.min} max={SETUP_LINK_DAYS.max} required />
    <Password />
  </div>
</ActForm>
