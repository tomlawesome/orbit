<script>
  import { onDestroy } from "svelte";
  import { ringFocusIn, ringFocusOut, ringOpens } from "./ring-closes.js";

  onDestroy(ringOpens);

  /**
   * THE FORGOTTEN-PASSWORD CARDS (#2172, ADR-0055 §11): Ask, then Sent.
   *
   * The words and the one field only: the host owns the POST and which card
   * stands, as it does for Identity.svelte.
   *
   * SENT IS ONE CARD FOR EVERY ADDRESS. The route answers a known address and
   * an unknown one alike, and this card must too: nothing here may depend on
   * anything but the address as it was typed and the instance's own settings.
   */
  /**
   * @type {{
   *   sent?: boolean,
   *   email?: string,
   *   sentTo?: string,
   *   contactAddress?: string,
   *   provider?: boolean,
   *   busy?: boolean,
   *   message?: string,
   *   onsubmit?: () => void,
   *   onprovider?: () => void,
   *   onback?: () => void,
   * }}
   */
  let {
    sent = false,
    email = $bindable(""),
    /* the address the request was sent with, outer spaces off */
    sentTo = "",
    /* whom to ask when no mail comes; "" when the instance names nobody */
    contactAddress = "",
    provider = false,
    busy = false,
    message = "",
    onsubmit = () => {},
    onprovider = () => {},
    onback = () => {},
  } = $props();

  const ready = $derived(email.trim().length > 0 && !busy);
</script>

<div id="formlayer">
  {#if sent}
    <section class="card waiting" aria-labelledby="cardask">
      <h2 class="waiting-head ask" id="cardask" tabindex="-1">Check your email</h2>
      <p class="note" role="status">If we can reset the password for <b>{sentTo}</b> by email, a link is on its way. Open it soon, it doesn’t last long.</p>
      <p class="note">Nothing yet? Have a look in spam first.</p>
      {#if provider}
        <p class="note tight">
          <button type="button" class="quietline" onclick={onprovider}>continue with your identity provider</button>
        </p>
      {/if}
      <p class="note tight said">
        <span>still nothing?</span>
        {#if contactAddress}<span>ask <b>{contactAddress}</b></span>{:else}<span>ask your administrator</span>{/if}
      </p>
      <p class="note after"><button type="button" class="quietline" onclick={onback}>back to sign in</button></p>
    </section>
  {:else}
    <!-- novalidate: any address gets the same Sent card, however odd it looks -->
    <form class="card waiting" novalidate aria-labelledby="cardask"
          onfocusin={ringFocusIn} onfocusout={ringFocusOut}
          onsubmit={(event) => { event.preventDefault(); if (ready) onsubmit(); }}>
      <h2 class="waiting-head ask" id="cardask" tabindex="-1">Forgot your password?</h2>
      <p class="note">Type your email and we’ll send you a link to choose a new one.</p>
      <div class="field">
        <label for="idemail">email</label>
        <input id="idemail" type="email" autocomplete="username" spellcheck="false"
               autocapitalize="none" autocorrect="off" inputmode="email" enterkeyhint="send"
               aria-label="Email address" bind:value={email} />
        <p class="err" class:shown={Boolean(message)} role="alert">{message}</p>
      </div>
      <button class="act" type="submit" disabled={!ready}>Send me a link</button>
      <p class="note after">
        <button type="button" class="quietline" disabled={busy} onclick={onback}>back to sign in</button>
      </p>
    </form>
  {/if}
</div>
