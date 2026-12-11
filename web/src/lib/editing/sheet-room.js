/**
 * THE ROW STAYS IN SIGHT (#2084; design/v19/reminders-row/round-1/
 * x-settings-days-lit.html, paint()): when a chooser opens as the bottom
 * sheet, the page is scrolled just far enough that the pressed value's row
 * ends 44px above the sheet's top, so the sheet never covers what it is
 * choosing for. It only ever scrolls the page down; a row already in the room
 * the sheet leaves does not move.
 *
 * @param {Element | null | undefined} from  the pressed value
 * @param {Element | null | undefined} sheet  the standing sheet
 */
export function scrollRowAboveSheet(from, sheet) {
  if (!from?.isConnected || !sheet) return;
  const row = from.closest(".kv, .p-kv") ?? from;
  const room = sheet.getBoundingClientRect().top || window.innerHeight - /** @type {HTMLElement} */ (sheet).offsetHeight;
  const beyond = row.getBoundingClientRect().bottom + 44 - room;
  if (beyond > 0) window.scrollBy({ top: beyond, behavior: "instant" });
}
