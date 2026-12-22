<script>
  /* The section on show, the same for the desk and the phone. */
  import Documents from "./Documents.svelte";
  import Mail from "./Mail.svelte";
  import People from "./People.svelte";
  import Systems from "./Systems.svelte";
  import ThisOrbit from "./ThisOrbit.svelte";

  /** @type {{ section: import("./problems.js").Section }} */
  let { section } = $props();
</script>

{#if section === "people"}<People />
{:else if section === "systems"}<Systems />
{:else if section === "mail"}<Mail />
{:else if section === "documents"}<Documents />
{:else}<ThisOrbit />{/if}
