<script>
  /* Sends somebody a setup link, from their card or after an email that did not go. */
  import ActForm from "./ActForm.svelte";
  import Field from "./Field.svelte";
  import Password from "./Password.svelte";
  import { useScreen } from "./screen.svelte.js";
  import { SETUP_LINK_DAYS } from "./words.js";

  /** @type {{ id: string, place: string, person: import("./screen.svelte.js").Mailed }} */
  let { id, place, person } = $props();
  const s = useScreen();
</script>

<ActForm {id} go="send the link" going="sending…" onsubmit={() => s.sendLink(id, place, person)}
         intro={person.email ? `Goes to ${person.email}. Any older link stops working.` : "Any older link stops working."}>
  <Field label="Link works for, in days" type="number" bind:value={s.draft.days} min={SETUP_LINK_DAYS.min} max={SETUP_LINK_DAYS.max} required />
  <Password />
</ActForm>
