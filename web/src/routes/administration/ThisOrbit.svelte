<script>
  /* The services Orbit runs on, what is set once, and which version this is. */
  import { buildLineOf } from "$lib/data/workspace.js";
  import ActForm from "./ActForm.svelte";
  import Field from "./Field.svelte";
  import NotRead from "./NotRead.svelte";
  import Said from "./Said.svelte";
  import Setting from "./Setting.svelte";
  import { setContact } from "./acts.svelte.js";
  import { servicesOf } from "./problems.js";
  import { useScreen, valueSaved } from "./screen.svelte.js";

  const s = useScreen();
  const view = $derived(/** @type {import("./words.js").AdminView} */ (s.view));
  const services = $derived([
    ...(view.health ? [{ id: "orbit", name: "Orbit", severity: null, off: false, word: "healthy", detail: "" }] : []),
    ...servicesOf(view),
  ]);
  const contact = $derived(view.contact);
  /** @param {Parameters<typeof setContact>[1]} partial */
  const save = (partial) => s.run("co", "co", (card, say) => setContact(contact, partial, {
    card, reread: s.reread, landed: () => { s.close("co"); }, shown: (value) => s.show("contact", value, "co"), wake: partial.action === "set" ? valueSaved("the public contact is saved", say) : say,
  }));
  const version = $derived(view.health?.build ? `Orbit ${buildLineOf(view.health.build)}`
    : (view.instance ?? "").split(" · self-hosted")[0].replace(/^ORBIT v?/, "Orbit ").replace(/CHANNEL |REVISION /g, ""));
</script>

<section class="ad-card ad-panel" aria-labelledby="ad-section">
  <div class="ad-head"><h2 id="ad-section" tabindex="-1">This Orbit</h2></div>

  <div class="ad-block">
    <h3>Services</h3>
    {#if view.failed.services}
      <NotRead name="Services" what="how the services are" />
    {:else}
      {#each services as service (service.id)}
        <div class="ad-kv ad-svc">
          <span class="ad-t">{service.name}{#if service.detail}<span class="ad-small">{service.detail.replaceAll(" · ", ", ")}</span>{/if}</span>
          <b><span class="ad-dot" class:ad-bad={service.severity === "bad"} class:ad-warn={service.severity === "warn"} class:ad-off={service.off}></span>{service.word}</b>
        </div>
      {/each}
    {/if}
  </div>

  <div class="ad-block">
    <h3>Set once</h3>
    {#if view.failed.contact}
      <NotRead name="Public contact" what="the public contact" />
    {:else if contact}
      <Setting id="co" name="Public contact" what="Who to ask when someone can’t sign in" label={contact.address ? "change public contact" : "set public contact"}
               value={contact.address ?? "not set"} words={contact.address ? "change…" : "set…"} draft={() => ({ address: contact.address ?? "" })}>
        <ActForm id="co" go="save" going="saving…" intro="Shown to people who can’t sign in, so they know who to ask. Anyone can read it, signed in or not."
                 onsubmit={() => save({ action: "set", address: s.draft.address.trim() })}>
          <Field label="Address" type="email" bind:value={s.draft.address} placeholder="help@example.com" autocomplete="off" required />
          {#snippet extra()}
            {#if contact.address}<button class="ad-btn" type="button" onclick={() => save({ action: "clear" })}>remove it</button>{/if}
          {/snippet}
        </ActForm>
      </Setting>
      <Said place="co" />
    {/if}
  </div>
  {#if view.failed.instance}<NotRead name="Version" what="the version" />{:else if version}<p class="ad-foot">{version} · self-hosted, nothing leaves this machine</p>{/if}
</section>
