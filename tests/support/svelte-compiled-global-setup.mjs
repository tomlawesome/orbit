// Vitest globalSetup (#2016): compile every web/src screen once per run into
// tmp/svelte-compiled/ and publish the path as `orbitSvelteCompiled`. #2017:
// all three recipes (svelte-compiled.mjs says what each holds).
import { join, resolve } from "node:path";

import { fillStore } from "./svelte-compiled.mjs";

const repo = resolve(import.meta.dirname, "../..");

export default async function setup({ provide }) {
  const store = join(repo, "tmp/svelte-compiled");
  await fillStore({ root: join(repo, "web/src"), store, recipes: ["screen", "page", "named"] });
  provide("orbitSvelteCompiled", store);
}
