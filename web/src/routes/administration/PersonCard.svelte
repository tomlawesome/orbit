<script>
  /*
   * One person, opened from the list: which systems they are in, and
   * everything an administrator can do for them. Your own card holds only
   * your address: the rest of these acts are never for yourself.
   */
  import { tick } from "svelte";
  import { initials } from "$lib/format.js";
  import Act from "./Act.svelte";
  import ActForm from "./ActForm.svelte";
  import Choice from "./Choice.svelte";
  import Field from "./Field.svelte";
  import LinkForm from "./LinkForm.svelte";
  import Password from "./Password.svelte";
  import Said from "./Said.svelte";
  import Sure from "./Sure.svelte";
  import { placePerson, setAddress, setAdministrator, setDisabled } from "./acts.svelte.js";
  import { useScreen } from "./screen.svelte.js";
  import { dayLong, expired, firstName } from "./words.js";

  /** @type {{ person: NonNullable<import("./words.js").AdminView["users"]>[number] }} */
  let { person } = $props();
  const s = useScreen();
  const PLACE = "person";
  /** An act by its name and whom it is for, so nobody's form, busy state or result is another's. @param {string} act */
  const of = (act) => `${act}-${person.id}`;

  const first = $derived(firstName(person.displayName));
  /* Without the session nobody can be told from the reader, so nobody can be changed. */
  const known = $derived(Boolean(s.view?.user));
  const me = $derived(person.id === s.view?.user?.id);
  const locked = $derived(Boolean(s.view?.metadata?.locked) || person.metadataStatus?.email === "metadata_locked");
  const damaged = $derived(!locked && person.metadataStatus?.email === "metadata_integrity_failed");
  const role = $derived(person.isPrimaryAdministrator ? "primary admin" : person.isInstanceAdmin ? "admin" : "");

  const systems = $derived((s.view?.households ?? []).map((system) => ({
    id: system.id, name: system.name, role: s.view?.rosters?.[system.id]?.find((member) => member.id === person.id)?.role ?? null,
  })));
  const theirs = $derived([...systems.filter((one) => one.role === "owner").map((one) => `${one.name} (owner)`), ...systems.filter((one) => one.role === "member").map((one) => one.name)]);
  const importing = $derived(new Set((s.view?.households ?? []).filter((system) => system.importInProgress).map((system) => system.id)));
  const others = $derived(systems.filter((one) => !one.role && !importing.has(one.id)));

  const place = () => {
    const system = systems.find((one) => one.id === s.draft.system);
    if (!system) return undefined;
    const id = of("place");
    return s.run(id, PLACE, (card, say) => placePerson(person, system, { card, reread: s.reread, landed: () => { s.close(id); }, wake: say }));
  };

  /** What the way to the sign-in provider carries for the address form. */
  const heldAddress = () => ({ address: { personId: person.id, email: s.draft.email ?? "" } });
  const saveAddress = async () => {
    const id = of("addr");
    /* Your own address is asked for twice: a mistyped one locks you out. The
       question comes up a turn later, so one double click cannot answer it. */
    if (me && s.draft.checked !== s.draft.email.trim()) {
      const typed = s.draft.email.trim();
      await tick();
      if (s.form === id) s.draft.checked = typed;
      return;
    }
    const { email, password } = s.draft;
    await s.send("email_address_set", id, PLACE, heldAddress(), (card, say) => setAddress(person, email, password, {
      card, actorHasPassword: s.actorHasPassword, own: me, reread: s.reread, landed: () => { s.close(id); }, wake: say,
    }));
  };
  const openAddress = () => s.openProven("email_address_set", of("addr"), { email: "", checked: null }, PLACE, { address: { personId: person.id, email: "" } });
  const checked = $derived(me && Boolean(s.draft.checked) && s.draft.checked === s.draft.email?.trim());

  const held = $derived({ admin: { personId: person.id } });
  const administrator = () => {
    const id = of("adm");
    const { password } = s.draft;
    return s.send("administrator_set", id, PLACE, held, (card, say) => setAdministrator(person, !person.isInstanceAdmin, password, {
      card, actorHasPassword: s.actorHasPassword, reread: s.reread, landed: () => { s.close(id); }, wake: say,
    }));
  };

  /** @param {"on" | "off"} act */
  const able = (act) => {
    const id = of(act);
    return s.run(id, PLACE, (card, say) => setDisabled(person, act === "off", {
      card, wake: (message, options) => {
        if (!options?.failure) s.close(id);
        say(message, options);
      }, reread: s.reread,
    }));
  };
</script>

<aside class="ad-card ad-who" aria-label={person.displayName}>
  {#snippet address()}
    {#if s.form === of("addr")}
      <ActForm id={of("addr")} going="setting…" onsubmit={saveAddress}
               go={me ? (checked ? `yes, use ${s.draft.checked}` : "check the address") : damaged ? "set the address" : "change address"}
               intro={me ? "Your next sign-in waits for an approval sent to the new address. If it’s mistyped you’ll be locked out, so you’ll be asked to check it before it’s saved."
                 : damaged ? `Until it’s set, Orbit can’t email ${first}.`
                   : `Setup links and sign-in approvals already sent to ${first} stop working. Send a new setup link afterwards if they need one.`}>
        <Field label={damaged ? "Address" : "New address"} type="email" bind:value={s.draft.email} placeholder={me ? "you@example.com" : "them@example.com"} autocomplete="off" required />
        <Password />
      </ActForm>
    {:else if damaged}
      <Act id={of("addr")} name={me ? "Set my address" : "Set their address"} what="The stored one is damaged and can’t be read" onclick={openAddress} />
    {:else}
      <Act id={of("addr")} name={me ? "Change my address" : "Change address"} what={`The address ${me ? "you sign" : `${first} signs`} in with`} onclick={openAddress} />
    {/if}
  {/snippet}

  <div class="ad-hd">
    <span class="ad-av" class:ad-adm={person.isInstanceAdmin} class:ad-off={person.disabledAt} aria-hidden="true">{initials(person.displayName)}</span>
    <span class="ad-t"><b id="ad-person" tabindex="-1">{person.displayName}</b><span class="ad-a">{person.email ?? "address can’t be read"}{role ? ` · ${role}` : ""}</span></span>
    {#if !s.pocket}<button class="ad-x" type="button" aria-label="Close" onclick={s.back}>×</button>{/if}
  </div>
  {#if s.view?.failed.owners}
    <p class="ad-foot">Orbit couldn’t read which systems {me ? "you’re" : "they’re"} in.</p>
  {:else}
    <p class="ad-foot">{theirs.length ? `In ${theirs.join(", ")}` : importing.size ? "No system shown while an import is running" : "Not in any system yet"}</p>
  {/if}
  {#if person.setupLinkEndsAt !== undefined}
    <p class="ad-foot">Hasn’t joined yet. {person.setupLinkEndsAt && !expired({ deleteAfter: person.setupLinkEndsAt }, s.view?.now)
      ? `The setup link works until ${dayLong(person.setupLinkEndsAt)}.` : "Their setup link has run out."}</p>
  {/if}
  <Said place={PLACE} />
  {#if known}
    <div class="ad-acts">
      {#if me}
        {#if !locked}{@render address()}{/if}
      {:else}
        {#if damaged && !person.isPrimaryAdministrator}{@render address()}{/if}
        {#if s.form === of("place")}
          <ActForm id={of("place")} go={`place ${first}`} intro={`${first} can see everything in the system you pick.`} onsubmit={place}>
            <Choice label="System" bind:value={s.draft.system} choices={others.map((system) => ({ value: system.id, words: system.name }))} />
          </ActForm>
        {:else if others.length}
          <Act id={of("place")} name="Place in a system" what={`Add ${first} to a system that’s already here`} onclick={() => s.open(of("place"), { system: others[0].id }, PLACE)} />
        {/if}
        <!-- The primary administrator's address and way back in are theirs alone: the server refuses anyone else. -->
        {#if !damaged && !locked && !person.isPrimaryAdministrator}{@render address()}{/if}
        {#if s.form === of("link")}
          <LinkForm id={of("link")} place={PLACE} {person} />
        {:else if !person.isPrimaryAdministrator}
          <Act id={of("link")} name="Send a new setup link" what={`If ${first} is locked out or never got the first one`} onclick={() => s.openLink(of("link"), PLACE, person)} />
        {/if}
        {#if !person.isPrimaryAdministrator && (person.isInstanceAdmin || !person.disabledAt)}
          {#if s.form === of("adm")}
            <ActForm id={of("adm")} go={person.isInstanceAdmin ? "remove admin access" : "give admin access"} onsubmit={administrator}
                     intro={person.isInstanceAdmin ? `${first} will no longer see this page.` : `${first} will be able to see every system and change everything here.`}>
              <Password />
            </ActForm>
          {:else}
            <Act id={of("adm")} name={person.isInstanceAdmin ? "Remove admin access" : "Give admin access"}
                 what={person.isInstanceAdmin ? `${first} keeps their own systems` : "Admins can see and change everything on this page"}
                 onclick={() => s.openProven("administrator_set", of("adm"), {}, PLACE, held)} />
          {/if}
        {/if}
        {#if person.disabledAt}
          {#if s.form === of("on")}
            <ActForm id={of("on")} go={`enable ${first}`} intro={`${first} gets back everything they had.`} onsubmit={() => able("on")} />
          {:else}
            <Act id={of("on")} name="Let them sign in again" what={`${first} was disabled on ${dayLong(person.disabledAt)}`} onclick={() => s.open(of("on"), {}, PLACE)} />
          {/if}
        {:else if s.form === of("off")}
          <Sure id={of("off")} question={`Disable ${person.displayName}?`} go={`disable ${first}`} onsubmit={() => able("off")}
                what="They’re signed out now and can’t sign in. Nothing of theirs is deleted, and you can undo this." />
        {:else}
          <Act id={of("off")} risk name="Disable" what={`Stop ${first} signing in. Nothing is deleted`} onclick={() => s.open(of("off"), {}, PLACE)} />
        {/if}
      {/if}
    </div>
    {#if locked}<p class="ad-foot">Addresses can’t be changed until the encryption key is back.</p>{/if}
  {/if}
</aside>
