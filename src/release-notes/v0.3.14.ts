import type { ReleaseNotes } from "./index";

// What v0.3.14 tells people (docs/releasing.md).
export const notes: ReleaseNotes = {
  version: "v0.3.14",
  forEveryone: [
    { lead: "Invitations", text: "After you follow an invitation, the welcome plays reliably, even if you have a second tab open." },
  ],
  forAdministrators: [
    { lead: "Sign-in", text: "This update includes security fixes, so please install it soon." },
    { lead: "Log", text: "If something unexpected goes wrong behind a sign-in screen, the cause is now written to the log." },
  ],
};
