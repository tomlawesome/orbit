<script>
  /* A few choices side by side, one of them pressed. */
  /** @type {{ label: string, value: string, choices: [string, string, boolean?][], onpick: (value: string) => void }} */
  let { label, value, choices, onpick } = $props();
</script>

<div class="ad-field" role="group" aria-label={label}>
  <span>{label}</span>
  <div class="ad-seg">
    {#each choices as [key, name, off] (key)}
      <button class="ad-pick" type="button" aria-pressed={value === key} disabled={off} onclick={() => onpick(key)}>{name}</button>
    {/each}
  </div>
</div>
