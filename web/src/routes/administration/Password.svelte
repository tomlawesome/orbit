<script>
  /*
   * The administrator's own password, on every form that needs it. Drawn only
   * for an account that has one: the others prove themselves at their sign-in
   * provider before the form opens (screen.svelte.js).
   */
  import Field from "./Field.svelte";
  import { useScreen } from "./screen.svelte.js";
  const s = useScreen();
</script>

{#if s.asksPassword}
  <Field label="Your password" type="password" bind:value={s.draft.password} autocomplete="current-password" required />
{/if}
