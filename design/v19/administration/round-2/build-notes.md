# Building administration round 2 (#2131)

Where today's screen says or does something the mock-up leaves out, or the mock-up draws something the
server doesn't give. Settled with the design, so the build invents nothing. The owner can overrule any line.

## People

- **"Hasn't joined yet" and the link's end date.** Drawn, so built. The people answer gains one read-only
  field, administrators only: when the person has no way to sign in yet, the end of their newest unused
  setup link, or that there is none. Card line: "Hasn't joined yet. The setup link works until 28 December."
  or "Hasn't joined yet. Their setup link has run out." The link itself is never in the answer.
- **Who can remove provider links.** In place of the button: "Only Ned, the primary admin, can remove these."
  A primary admin without a password: "Set a password first, in Settings, Sign-in methods" (a link).
- **Failed session read.** In People, above the list: "Your own row can't be shown. Orbit couldn't tell who is
  signed in, so nobody can be changed." with "try again". Rows show; opening one shows no actions.
- **Results, refusals, undo and a refused email.** Said where the action was: in the person's card, the form's
  place, or under the button. A refused email is a red line with "send again". On a phone the wake line keeps
  its job for anything it says today. An undo stays beside the result that offers it.
- **Second press on your own address:** the button becomes "yes, use new@example.com".
- **A disabled person** is offered "Enable" and never "Give admin access"; an admin who is disabled can still
  have it removed. The mock-up is wrong there.

## Mail

- **Setup check result**, beside its action: "Outgoing mail failed", "Incoming mail failed" or both, then
  "The server log says why."
- **Settings that couldn't be copied**, under Sending when it isn't set up: "The SMTP lines in .env-orbit
  couldn't be copied: they are incomplete or unusable. Set sending up here. How ↗" (or "the encryption key
  couldn't be read").
- **Fetch now** says "Fetching…" while it runs, then its result under it. When it can't run, the reason takes the
  place of its explanation. Paused: the Mailbox line reads "Paused. Mail is waiting in the mailbox." with an
  amber dot and a "resume" button in the main row; "Pause collecting" goes from the fold.

## Limits and contact

- **Public contact** form: "remove it" beside "save" once an address is set. It keeps the note that anyone can
  read it, signed in or not.
- **Document, message and export limits:** the row's second line says "The default" or "Set by an admin. The
  default is 50 MB." The form has "use the default (50 MB)" once changed, and keeps today's range and what
  happens to files already kept. The document form keeps "Mail has its own limit, under Mail" and the
  reverse-proxy line.

## Problems, documents and services

- **Recovery bundle.** The commands and the custody sentence live in the administrator guide, which the button
  opens at that section. The phone's sheet goes. Check the guide holds both before removing them.
- **Page previews:** the size, and how many are not yet drawn. No "212 kept": there is no such count. Unknown
  figures say "unknown", never 0.
- **A service** shows its detail under its name whenever it isn't healthy; healthy ones show the word only. Colours
  follow what the server's tone says today: down is red, a warning is amber. Either also counts as something
  that needs you, with "see services", as in "Something wrong".
- **Not-read words:** "<Name> can't be shown", then "Orbit couldn't read <what>. Nothing has changed.", with
  "Tried again, still no answer." after a second failure. Names: Systems, Mailbox, Sending, Largest message,
  Document jobs, Largest document, Exports kept, Services, Public contact, Version, Key change, Encrypted
  details, Recovery bundle. Key change, Encrypted details and Recovery bundle say it in the problems block.
- **"new system" hidden because something wasn't read:** the same row, in Systems, headed "A new system can't be made
  just now." With the list of people unread: "Orbit couldn't read the list of people, so there's nobody to pick as its
  owner. Nothing has changed." With the signed-in account unread, or both: "Orbit couldn't tell who is signed in.
  Nothing has changed." After a second failure both add the same extra words as above.

## Settled after the tests were written

- **A disabled person's action** is titled as drawn: "Let them sign in again".
- **A service that isn't healthy**, under "Needs you": "<Service> isn't working" when it is down, "<Service> needs a
  look" for a warning. The service's own detail is the second line. It comes after the other rows of the same
  severity; red always comes before amber.
- **Exports kept, by default:** "The default", or "Set by an admin. The default is 2 for each system, 10 GB in all,
  for 6 hours." The figures come from the server.
- **Someone linked only to a provider that was removed** has joined, so they never read "hasn't joined yet" and
  the server leaves `setupLinkEndsAt` out for them. The field is for people who have never had a way to sign in.

## Settled after the first build

- **"System" and "Owner"** use Orbit's own chooser, never a browser `<select>` (owner decision 43). The mock-up drew
  a `<select>` only as a stand-in.
- **People order:** you first, then everyone else by name, A to Z, in the reader's language. Someone with no name sorts
  by their address. The same order on desk and phone.
- **Address shape.** The mailbox's Connection details gain "Addresses look like", with today's value. It is on
  today's screen, so it isn't dropped.
- **The "Needs you" box is solid.** Its red or amber tint sits on the card's own ground, so the drawing behind never
  shows through the words.
- **The drawn station stays in every theme**, as on the other screens. The mock-up left it out of the lighter themes
  only because it used a picture of the dark one.
- **Saved settings** show the save's own answer at once, then what the re-read says (#2012). A refused save never
  shows the new value.
- **Owner of a new system starts as you.** You are first in the list, so you are the one already picked. Before, it
  was whoever the server listed first, which nobody could predict. If you are not in the list, the first person shown.

## Settled after the review

- **An act belongs to one person, system or address.** Two people's acts of the same kind never share a busy state, a
  form or a result. If the reader has moved on before an answer lands, it closes nothing, clears nothing and says
  nothing on the new place; the phone's wake line still says it. The screen still re-reads.
- **"Can't send" and "can't collect" need a failure that still stands.** A failed test stops counting once something
  newer shows otherwise: for sending, settings saved or mail sent after it; for the mailbox, settings or password
  saved, or a good check, after it. A test made while the mailbox was paused never counts. "Last test" in the
  details still tells what the test said.
- **When it stopped:** the time alone today, the day and the time otherwise ("Since 21 December, 09:40", "Stopped on
  21 December at 09:40.").
- **Sending someone a setup link** re-reads, so "has run out" goes as "sent" arrives.
- **Largest message** shows whether or not a mailbox is set up, and "can't be shown" is never inside a closed fold. While
  no mailbox is set up, or the limit can't be read, it is a row of its own under Mailbox.
- **Re-reads:** an older answer never replaces a newer one.
- **A refused save clears the password** and keeps everything else that was typed.
- **Documents:** the healthy line counts jobs, "N jobs done". A failed job of any kind other than reading is "A document
  job failed", the same words as "Needs you".
- **A system being imported:** its card says "Being imported. Its people show once it's done." Nobody is told they are
  in no system because of it: while one is being imported, a person in no other system reads "No system shown while
  an import is running", and is still offered a place in the other systems.
- **Kept from the old screen**, in the details folds: when the mailbox was last verified and how it went; how mail is
  recognised (the first-recipient header); the sending connection's security (STARTTLS or TLS); what was last sent,
  beside when. Sender name keeps its 80-character limit. Sending that has settings but isn't ready keeps its details
  and its "test outgoing mail" button.
- **Names of the kept rows:** "Last verified" (when, then "worked" or "failed"; "never" if it hasn't been), "Mail recognised
  by" (the header), "Connection security" ("STARTTLS", "TLS"), "Last sent" (what, then when).
- **The phone's Mail line** on another day: "Not sending since 21 December, 09:40", or "Not collecting since…", as it reads
  today with the time alone.
- **The mailbox has no "settings saved" time.** A good verification newer than the failed test counts instead, beside
  the password's time and a good check.
- **"Last verified" after a failure** says "failed, last worked 3 November", or "failed" if it never worked: the time Orbit
  keeps is the last good one's, not the failure's.
