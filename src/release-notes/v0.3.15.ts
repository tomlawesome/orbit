import type { ReleaseNotes } from "./index";

// What v0.3.15 tells people (docs/releasing.md).
export const notes: ReleaseNotes = {
  version: "v0.3.15",
  forEveryone: [
    { lead: "Forgotten password", text: "Press “forgot your password?” on the sign-in page and Orbit emails you a link to choose a new one." },
    { lead: "Password changed", text: "When a link replaces your password, Orbit emails you to say so." },
    { lead: "Settings", text: "If your Orbit has moved to a new sign-in provider, Settings now offers to link your account there." },
  ],
  forAdministrators: [
    { lead: "Sign-in", text: "This update includes security fixes, so please install it soon." },
    { lead: "Your own password", text: "Administrators cannot reset by email. Another administrator can send you a setup link, and the primary administrator uses the recovery link made on the server." },
    { lead: "Wrong passwords", text: "Orbit can slow down and block an internet address that keeps getting passwords wrong. It is off until you name your reverse proxy in ORBIT_TRUSTED_PROXIES." },
    { lead: "Household archive", text: "Only a household's owners and administrators can download its archive." },
    { lead: "Updates", text: "An update that did not finish and cannot be carried on or undone now has a way out, and Repair or the update tells you the command." },
  ],
};
