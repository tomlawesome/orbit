import type { ReleaseNotes } from "./index";

// What v0.3.11 tells people (docs/releasing.md); wording approved by the owner, 2026-12-12 (83a).
export const notes: ReleaseNotes = {
  version: "v0.3.11",
  forEveryone: [
    { lead: "Inbox", text: "On a desk the Inbox is one column, with your relay address in a drawer at the top, then what is waiting, then what is filed, and the phone has the same drawer." },
    { lead: "Reminders", text: "Editing an item offers the same reminder days as adding one, and shows the days from Settings when the item has none of its own." },
    { lead: "Key date", text: "An item's date is called its key date on every screen." },
    { lead: "Mail from Orbit", text: "Mails show their words and button as soon as you open them, and one forwarded email brings one review mail, not two." },
    { lead: "Sending address", text: "Adding a sending address sends its check mail at once, and the link in it opens a screen that says the check worked." },
    { lead: "Error messages", text: "An error on screen says only what Orbit saw, and no longer blames your connection for a cause it cannot see." },
    { lead: "Household export", text: "An export is made in the background, so you can leave the page, and Orbit emails you when it is ready." },
  ],
  forAdministrators: [
    { lead: "Update", text: "An update shows its plan first, takes and checks its own backup, and puts the old version back if the new one does not come up healthy." },
    { lead: "Stopped updates", text: "An update that was stopped part way is carried on by the next run, and Repair leaves an unfinished update alone." },
    { lead: "People", text: "You can give or remove administrator access, and disable or enable an account from the desk as well as the phone." },
    { lead: "Installer", text: "The installer menu has a Configure entry that changes the optional services and the scanner, with a backup taken first." },
    { lead: "Scanner alert", text: "The scanner alert waits five minutes before it mails you, and an all-clear follows when the scanner answers again." },
    { lead: "Repair", text: "Repair reports a missing push key, picks up settings changed while Orbit was stopped, and no longer says a sign-in secret is missing when single sign-on is off." },
    { lead: "Restore", text: "A backup made by a newer Orbit is refused at the start, with the reason." },
  ],
};
