<script>
  /* One size limit, in whole megabytes: the document's and the mail message's. */
  import ActForm from "./ActForm.svelte";
  import Field from "./Field.svelte";
  import { useScreen, valueSaved } from "./screen.svelte.js";
  import { megabytes } from "./words.js";

  /**
   * @type {{ id: string, key: "uploadLimit" | "mailLimit", label: string, limit: NonNullable<import("./words.js").AdminView["uploadLimit"]>, more: string,
   *   set: (current: any, partial: any, on: any) => Promise<unknown>, children?: import("svelte").Snippet }}
   */
  let { id, key, label, limit, more, set, children } = $props();
  const s = useScreen();
  const MB = 1048576;
  /** @param {{ action: "set", megabytes: number } | { action: "default" }} partial */
  const save = (partial) => s.run(id, id, (card, say) => set(limit, partial, { card, reread: s.reread, landed: () => { s.close(id); }, shown: (/** @type {typeof limit} */ value) => s.show(key, value, id),
    wake: partial.action === "set" ? valueSaved("the new limit is saved", say) : say }));
</script>

<ActForm {id} go="save" going="saving…" onsubmit={() => save({ action: "set", megabytes: Number(s.draft.size) })}>
  {@render children?.()}
  <Field {label} type="number" inputmode="numeric" step="1" min={Math.round(limit.minBytes / MB)} max={Math.round(limit.ceilingBytes / MB)} bind:value={s.draft.size} required />
  <p class="ad-small">From {megabytes(limit.minBytes)} to {megabytes(limit.ceilingBytes)}. {more}</p>
  {#snippet extra()}
    {#if limit.overrideBytes !== null}
      <button class="ad-btn" type="button" onclick={() => save({ action: "default" })}>use the default ({megabytes(limit.defaultBytes)})</button>
    {/if}
  {/snippet}
</ActForm>
