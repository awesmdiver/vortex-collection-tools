'use strict';
// How the pages draw a refusal of the ignore check (lib/ignored-mod-check.js): a mod that is Ignored, or collection
// rules that could not be read. The approved layout (DESIGN.md, "A warning of several paragraphs: one triangle, one
// left edge"). The message's line breaks are its paragraphs. All text is escaped here.
//
// Update Collection's own "rules cannot be read" message is drawn by its own page script, not by this.

// How each of those messages starts (scripts/test-rebuild-ignored-mods.js holds these against the server's words).
const VCT_IGNORE_WARNING_STARTS = [
  'This mod is marked Ignored in Vortex,',
  'Could not read collection rules from Vortex',
  'You ignored another file of this mod in Vortex.',
  'Skipped to be safe.',
  'Your copy is newer than the version in this collection.',
  "The tool can't tell for sure how your copy compares",
];

function vctIsIgnoreWarning(message) {
  const text = String(message || '');
  return VCT_IGNORE_WARNING_STARTS.some((start) => text.startsWith(start));
}

// One <p> per paragraph. For a box whose title already has the triangle: put these in a .callout__body.
function vctWarningParagraphs(message) {
  const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return String(message || '').split('\n').map((p) => `<p>${esc(p)}</p>`).join('');
}

// A whole warning box with its own one triangle, for a pop-up without a title icon or for a row.
function vctIgnoreWarningHtml(message) {
  return '<div class="callout callout--warning ignore-warning"><div class="callout__body callout__body--icon">'
    + `<span class="callout__icon">⚠️</span>${vctWarningParagraphs(message)}</div></div>`;
}

// Dual-context, like status-labels.js: page globals in the browser, require()-able in a test.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { vctIsIgnoreWarning, vctWarningParagraphs, vctIgnoreWarningHtml, VCT_IGNORE_WARNING_STARTS };
}
