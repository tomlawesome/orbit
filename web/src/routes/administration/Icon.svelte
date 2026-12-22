<script>
  /*
   * The administration screen's drawings: one for each section, and the
   * chevron on whatever opens (design/v19/administration/round-2/shared.js).
   */
  /** @type {{ name: "chevron" | import("./problems.js").Section }} */
  let { name } = $props();
</script>

{#if name === "chevron"}
  <svg class="ad-chev" viewBox="0 0 14 14" aria-hidden="true"><path d="M5 2.5 9.5 7 5 11.5" /></svg>
{:else}
  <svg class="ad-ico" viewBox="0 0 20 20" aria-hidden="true">
    {#if name === "people"}
      <circle cx="7.5" cy="7" r="3" /><path d="M2 16.5c.4-3.3 2.6-5 5.5-5s5.1 1.7 5.5 5M13 4.3a2.8 2.8 0 0 1 0 5.4M15 12c1.8.7 2.8 2.2 3 4.5" />
    {:else if name === "systems"}
      <circle cx="10" cy="10" r="7.5" /><circle cx="10" cy="10" r="1.5" /><circle cx="15.3" cy="4.7" r="1.6" />
    {:else if name === "mail"}
      <rect x="2.5" y="4.5" width="15" height="11" rx="2" /><path d="m3 6 7 5 7-5" />
    {:else if name === "documents"}
      <path d="M5 2.5h6.5L15.5 6.5v11h-10.5z M11.5 2.5v4h4M7.5 10.5h5M7.5 13.5h5" />
    {:else}
      <path d="M3 5.5h14M3 10h14M3 14.500h14" /><circle cx="7" cy="5.5" r="1.7" /><circle cx="13" cy="10" r="1.7" /><circle cx="8.5" cy="14.5" r="1.7" />
    {/if}
  </svg>
{/if}
