import type { ReleaseNotes } from "./index";

// What v0.3.12 tells people (docs/releasing.md).
export const notes: ReleaseNotes = {
  version: "v0.3.12",
  forEveryone: [
    { lead: "Page not found", text: "On a phone, the glow on the page-not-found screen no longer covers the words." },
  ],
  forAdministrators: [
    { lead: "Update", text: "If measuring for the backup makes no progress for 10 minutes, the update stops with nothing changed and tells you what to check." },
    { lead: "Restore", text: "If a restore is stopped during its final clean-up, the next restore command finishes the clean-up, so no copy of your data is left behind." },
  ],
};
