# The 404's words

`notfound/words.json` is a byte-for-byte copy of ai/orbit-site's
`assets/notfound/words.json`: the line, the link and the name, in each
language the site's 404 offers, English first (#2048). The 404 page
(`routes/+error.svelte`) reads the row of languages from it and holds nothing
of its own. Never edit the copy: change the words in ai/orbit-site and let the
import carry them here.

The copy lives in its own folder, with the record beside it in
`notfound.upstream.json` (project, ref, commit, path, and a sha256 over the
sorted paths and contents). This note is outside the folder so that the hash
covers only what upstream sends.

- `scripts/ci/import-door.sh` (the scheduled `door_import` job) fetches
  `assets/notfound/` from orbit-site's `main` and proposes any change as a merge
  request from `chore/notfound-import-<new tree>-on-<recorded tree>`, apart from
  the door's own `chore/door-import-...` branch.
- `scripts/ci/check-door-unchanged.sh` (the fast lane) fails when the copy no
  longer matches the record.
