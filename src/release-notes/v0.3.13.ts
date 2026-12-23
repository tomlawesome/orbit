import type { ReleaseNotes } from "./index";

// What v0.3.13 tells people (docs/releasing.md).
export const notes: ReleaseNotes = {
  version: "v0.3.13",
  forEveryone: [
    { lead: "Household archive", text: "On a phone, the date an archive is ready until is shown in full instead of being cut off." },
    { lead: "About", text: "The links to other sites on the About page no longer tell those sites your Orbit's address." },
  ],
  forAdministrators: [
    { lead: "Administration", text: "The page is now five sections: People, Systems, Mail, Documents and This Orbit. Anything that needs you is in one box at the top, with a button that takes you to it." },
    { lead: "People", text: "Pick a person to see their systems, everything you can do for them, and until when an invited person's setup link works." },
    { lead: "Mail", text: "The mailbox and sending each have their own test button, and the answer appears beneath it." },
    { lead: "Settings", text: "When you save a limit, the public contact or the sending settings, the new value shows at once." },
    { lead: "Virus scanner", text: "If the virus scanner stops, it now starts again by itself. Before, it stayed down and new documents were held until somebody restarted it." },
    { lead: "Restore", text: "If a restore fails and the backups disk is full, Orbit starts again with your old data and tells you to free some space, instead of staying stopped." },
  ],
};
