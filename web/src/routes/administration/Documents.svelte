<script>
  /* How the reading of documents is going, and the two limits on what is kept. */
  import { clockOf, localZone, plural } from "$lib/format.js";
  import ActForm from "./ActForm.svelte";
  import Field from "./Field.svelte";
  import Fold from "./Fold.svelte";
  import NotRead from "./NotRead.svelte";
  import Said from "./Said.svelte";
  import Setting from "./Setting.svelte";
  import SizeForm from "./SizeForm.svelte";
  import { retryJob, setArchiveStorage, setUploadLimit } from "./acts.svelte.js";
  import { documentsOf, failedJobs, jobKind, jobReason } from "./problems.js";
  import { useScreen } from "./screen.svelte.js";
  import { JOB_STATES, gigabytes, megabytes, plainly, storeSize } from "./words.js";

  const INSTALL_HREF = "https://github.com/tomlawesome/orbit/blob/main/docs/installing.md#what-you-need";
  const GB = 1073741824;
  const s = useScreen();
  const view = $derived(/** @type {import("./words.js").AdminView} */ (s.view));
  const documents = $derived(documentsOf(view, s.retried));
  const clock = (/** @type {string} */ at) => clockOf(at, localZone());
  /** "One document" up to nine, then figures. @param {number} n */
  const NUMBERS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
  const reading = $derived.by(() => {
    const { failures, waiting, done } = documents;
    if (!failures) return `${waiting ? `${waiting} waiting` : "Nothing waiting"}. ${plural(done, "job")} done.`;
    const failed = documents.reading ? `${NUMBERS[failures] ?? failures} document${failures === 1 ? "" : "s"} couldn’t be read` : failedJobs(documents);
    return `${failed}. ${done} other${done === 1 ? " is" : "s are"} done.`;
  });
  /** Newest first, and never the failures drawn above. */
  const recent = $derived(documents.jobs.filter((job) => job.status !== "failed").toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)));
  /** @param {(typeof recent)[number]} job */
  const stateOf = (job) => (job.status === "completed" ? "done" : JOB_STATES[job.status]?.word ?? plainly(job.status));
  /** Why a job failed the last time, for one that is being tried again. @param {(typeof recent)[number]} job */
  const triedOf = (job) => (job.status === "retry" ? `. ${job.lastErrorCode ? `${jobReason(job)}. ` : ""}Tried ${plural(job.attempts, "time")}` : "");
  /** @param {(typeof recent)[number]} job */
  const retry = (job) => s.run(`retry-${job.id}`, "jobs", (card, say) => retryJob(job, { card, retried: s.retried, wake: say }));

  const exportsKept = $derived(view.archiveStorage);
  const keptWords = (/** @type {{ keepPerHousehold: number, maxTotalBytes: number }} */ kept) => `${kept.keepPerHousehold} for each system, ${gigabytes(kept.maxTotalBytes)} in all`;
  const exportsSet = $derived(Boolean(exportsKept && Object.values(exportsKept.overrides ?? {}).some((value) => value !== null && value !== undefined)));
  /** @param {Parameters<typeof setArchiveStorage>[1]} partial */
  const saveExports = (partial) => s.run("ex", "ex", (card, say) => setArchiveStorage(exportsKept, partial, { card, reread: s.reread, landed: () => { s.close("ex"); }, shown: (value) => s.show("archiveStorage", value, "ex"), wake: say }));
</script>

<section class="ad-card ad-panel" aria-labelledby="ad-section">
  <div class="ad-head"><h2 id="ad-section" tabindex="-1">Documents</h2></div>

  <div class="ad-block">
    <h3>Reading documents</h3>
    {#if view.failed.operations}
      <NotRead name="Document jobs" what="the document jobs" />
    {:else}
      <p class="ad-say"><span class="ad-dot" class:ad-bad={documents.failures}></span><span>{reading}</span></p>
      {#each documents.failed as job (job.id)}
        <div class="ad-row ad-job">
          <span class="ad-t"><b>{jobKind(job.kind)}, job {job.id.slice(0, 4)}</b><span>{jobReason(job)}. Tried {plural(job.attempts, "time")}, last at {clock(job.updatedAt)}</span></span>
          <button class="ad-btn ad-main" type="button" aria-label={`Retry ${jobKind(job.kind).toLowerCase()}, job ${job.id.slice(0, 4)}`} aria-busy={s.busy(`retry-${job.id}`)} onclick={() => retry(job)}>retry</button>
        </div>
      {/each}
      <Said place="jobs" />
      <Fold id="jobs" name="Recent jobs">
        {#each recent as job (job.id)}
          <div class="ad-kv"><span>{jobKind(job.kind)}, job {job.id.slice(0, 4)}</span><b>{stateOf(job)}, {clock(job.updatedAt)}{triedOf(job)}</b></div>
        {/each}
        <p class="ad-foot">The 25 most recent are shown. {#if view.previews}Page previews: {storeSize(view.previews.bytes)}, {view.previews.pending === null ? "how many are waiting is unknown" : view.previews.pending ? `${view.previews.pending} waiting` : "none waiting"}.{/if}</p>
      </Fold>
    {/if}
  </div>

  <div class="ad-block">
    <h3>Limits</h3>
    {#if view.failed.uploadLimit}
      <NotRead name="Largest document" what="the size limit for documents" />
    {:else if view.uploadLimit}
      {@const limit = view.uploadLimit}
      <Setting id="up" name="Largest document" label="change largest document" value={megabytes(limit.maxBytes)}
               what={limit.overrideBytes === null ? "The default" : `Set by an admin. The default is ${megabytes(limit.defaultBytes)}.`}
               draft={() => ({ size: Math.round(limit.maxBytes / 1048576) })}>
        <SizeForm id="up" key="uploadLimit" label="Largest document, in MB" {limit} set={setUploadLimit} more="Documents already kept are unaffected. Mail has its own limit, under Mail.">
          <p>If something sits in front of Orbit, such as a reverse proxy, it must allow files this big too. <a class="ad-inline" href={INSTALL_HREF} target="_blank" rel="noopener noreferrer">The install guide says how ↗</a></p>
        </SizeForm>
      </Setting>
      <Said place="up" />
    {/if}
    {#if view.failed.archiveStorage}
      <NotRead name="Exports kept" what="the export settings" />
    {:else if exportsKept}
      {@const kept = exportsKept}
      {@const usual = { ...kept, ...kept.defaults }}
      <Setting id="ex" name="Exports kept" label="change exports kept" value={plural(kept.retentionHours, "hour")}
               what={exportsSet ? `Set by an admin. The default is ${keptWords(usual)}, for ${plural(usual.retentionHours, "hour")}.${keptWords(kept) === keptWords(usual) ? "" : ` Here: ${keptWords(kept)}.`}` : `The default. ${keptWords(kept)}`}
               draft={() => ({ hours: kept.retentionHours, each: kept.keepPerHousehold, space: Math.max(1, Math.round(kept.maxTotalBytes / GB)) })}>
        <ActForm id="ex" go="save" going="saving…" intro="When a system has more than its number, the oldest goes. When all of them pass the space, the oldest downloaded one goes first."
                 onsubmit={() => saveExports({ action: "set", retentionHours: Number(s.draft.hours), keepPerHousehold: Number(s.draft.each), maxTotalGigabytes: Number(s.draft.space) })}>
          <div class="ad-two">
            <Field label="Keep for, in hours" type="number" step="1" min={kept.bounds.retentionHours[0]} max={kept.bounds.retentionHours[1]} bind:value={s.draft.hours} required />
            <Field label="Kept per system" type="number" step="1" min={kept.bounds.keepPerHousehold[0]} max={kept.bounds.keepPerHousehold[1]} bind:value={s.draft.each} required />
          </div>
          <Field label="Space for all of them, in GB" type="number" step="1" min={kept.bounds.maxTotalGigabytes[0]} max={kept.bounds.maxTotalGigabytes[1]} bind:value={s.draft.space} required />
          <p class="ad-small">From {kept.bounds.retentionHours[0]} to {kept.bounds.retentionHours[1]} hours, {kept.bounds.keepPerHousehold[0]} to {kept.bounds.keepPerHousehold[1]} per system, {kept.bounds.maxTotalGigabytes[0]} GB and up. A shorter time applies to exports already written.</p>
          {#snippet extra()}
            {#if exportsSet}<button class="ad-btn" type="button" onclick={() => saveExports({ action: "default" })}>use the default</button>{/if}
          {/snippet}
        </ActForm>
      </Setting>
      <Said place="ex" />
    {/if}
  </div>
</section>
