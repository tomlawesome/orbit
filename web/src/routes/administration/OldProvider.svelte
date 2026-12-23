<script>
  /*
   * A sign-in provider that has been switched off while people are still
   * linked to it (#1676, ADR-0041 §6). Removing the links belongs to the
   * primary administrator, with a password; the server decides again.
   */
  import LinkForm from "./LinkForm.svelte";
  import Password from "./Password.svelte";
  import Sure from "./Sure.svelte";
  import { plural } from "$lib/format.js";
  import { canRemove, providerRows, removeNow, signedOutToo } from "./providers.js";
  import { useScreen } from "./screen.svelte.js";
  import { SETUP_LINK_DAYS, dayLong, firstName, namesOf, providerHost, refusedWords } from "./words.js";

  const s = useScreen();
  const rows = $derived(providerRows(s.providers));
  const primary = $derived(s.providers.links?.primary);

  /** What the question says will happen. @param {import("./acts.svelte.js").Provider} provider */
  const what = (provider) => {
    const stranded = provider.stranded.map((member) => firstName(member.displayName));
    const names = stranded.length > 1 ? `${stranded.slice(0, -1).join(", ")} and ${stranded.at(-1)}` : stranded[0];
    return [
      stranded.length === 0 ? "Everyone linked to it has a password and can still sign in."
        : stranded.length === 1 ? `${names} has no password, so is emailed a setup link that works for ${SETUP_LINK_DAYS.fallback} days.`
          : `${names} have no password, so each is emailed a setup link that works for ${SETUP_LINK_DAYS.fallback} days.`,
      ...(signedOutToo(s.providers, provider, s.view) ? ["You signed in through it today, so you’ll be signed out too."] : []),
    ].join(" ");
  };

  /** @param {import("./acts.svelte.js").Provider} provider */
  const remove = (provider) => {
    const id = `links-${provider.issuer}`;
    return s.run(id, id, async (card) => {
      s.providers.password = s.draft.password;
      await removeNow(s.providers, provider);
      card.problem = s.providers.card.problem;
      if (!card.problem) s.close(id);
      else if (s.form === id) s.draft.password = "";
    });
  };
  /** Somebody whose email was refused, as the link form wants them. @param {{ userId: string, name: string }} one */
  const mailed = (one) => ({ id: one.userId, displayName: one.name, email: s.view?.users?.find((person) => person.id === one.userId)?.email });
</script>

{#if rows.length}
  <div class="ad-block ad-oldp">
    <h3>Old sign-in provider</h3>
    {#each rows as { issuer, provider, done } (issuer)}
      {@const host = providerHost(issuer)}
      {@const id = `links-${issuer}`}
      <div class="ad-said" role="status">
        {#if done}
          <p class="ad-say"><span class="ad-dot"></span><span>{plural(done.count, "link")} to {host} removed at {done.at}.{done.mailed.length
            ? ` ${namesOf(done.mailed.map(firstName))} ${done.mailed.length === 1 ? "was sent a setup link that works" : "were each sent a setup link that works"} until ${dayLong(done.until)}.` : ""}</span></p>
          {#each done.notMailed as one (one.userId)}
            {@const again = `again-${one.userId}`}
            {#if s.said[again] && !s.said[again].bad}
              <p class="ad-say"><span class="ad-dot"></span><span>{firstName(one.name)} was sent a setup link too.</span></p>
            {:else}
              <div class="ad-needrow">
                <span class="ad-dot ad-bad"></span><span class="ad-t"><b>{firstName(one.name)} wasn’t emailed</b><span>{s.said[again]?.why ?? s.said[again]?.text ?? refusedWords(one.reason)}</span></span>
                {#if s.form !== again}<button class="ad-btn ad-main" id={`ad-act-${again}`} type="button" onclick={() => s.openLink(again, again, mailed(one))}>send again</button>{/if}
              </div>
            {/if}
          {/each}
        {/if}
        {#if s.providers.refusal === issuer}
          <p class="ad-tellit ad-say"><span class="ad-dot ad-warn"></span><span>Nothing was removed. Some of them have no password, and Orbit can’t email them a way in until sending works. <button class="ad-link" type="button" onclick={() => s.go("mail")}>Set up mail first</button></span></p>
        {/if}
      </div>
      {#each done?.notMailed ?? [] as one (one.userId)}
        {#if s.form === `again-${one.userId}`}<LinkForm id={`again-${one.userId}`} place={`again-${one.userId}`} person={mailed(one)} />{/if}
      {/each}
      {#if provider && !done}
        {#if s.form === id}
          <Sure {id} question={`Remove the links to ${host}?`} title={`Remove ${plural(provider.members.length, "link")} to ${host}?`} what={what(provider)}
                go={`remove ${plural(provider.members.length, "link")}`} keep="keep them" onsubmit={() => remove(provider)}>
            <Password />
          </Sure>
        {:else}
          <div class="ad-set">
            <span class="ad-t"><b>{host}</b><span>Switched off, but {provider.members.length === 1 ? "1 person is" : `${provider.members.length} people are`} still linked to it</span></span>
            {#if canRemove(s.providers)}
              <button class="ad-btn" id={`ad-act-${id}`} type="button" onclick={() => { s.providers.refusal = null; s.open(id, {}, id); }}>remove links…</button>
            {/if}
          </div>
          {#if !s.providers.links?.viewerIsPrimary}
            <p class="ad-foot">Only {primary ? `${firstName(primary.displayName)}, the primary admin,` : "the primary admin"} can remove these.</p>
          {:else if !canRemove(s.providers)}
            <p class="ad-foot"><a class="ad-inline" href="/settings#sign-in-methods">Set a password first, in Settings, Sign-in methods</a></p>
          {/if}
        {/if}
      {/if}
    {/each}
  </div>
{/if}
