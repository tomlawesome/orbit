<script>
  /* One labelled box in a form. Everything but its label goes on the input. */
  /** @type {{ label: string, value: any, type?: string } & Record<string, any>} */
  let { label, value = $bindable(), type = "text", ...rest } = $props();
</script>

<label class="ad-field">{label}<input class="ad-input" {type} bind:value {...rest} /></label>
