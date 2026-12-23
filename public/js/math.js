// Text that may contain LaTeX, turned into HTML with the math typeset by KaTeX.
//
// Summaries and abstracts carry math as $x_i$, $$...$$, \(...\) or \[...\].
// Everything outside the math is escaped, so the result is safe to insert as HTML.

import katex from "/vendor/katex/katex.mjs";
import { escapeHtml } from "./util.js";

// Inline $...$ follows the usual rules so prices are left alone: the opening $ is
// followed by a non-space, the closing $ is preceded by a non-space and not followed
// by a digit ("it costs $5 and $10" is not math).
const MATH = /\$\$([^$]+?)\$\$|\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\d)|\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]/g;

function typeset(tex, display) {
  try {
    return katex.renderToString(tex, { displayMode: display, throwOnError: true, strict: "ignore", output: "html" });
  } catch {
    // Not something KaTeX understands (a paper's own macro, say): show the source plainly.
    return `<code class="tex">${escapeHtml(tex)}</code>`;
  }
}

const plain = (text) => escapeHtml(text).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>");

/** One line of text -> HTML, with math typeset and **bold** / `code` honoured. */
export function renderRich(text) {
  text = String(text ?? "");
  let html = "";
  let last = 0;
  for (const match of text.matchAll(MATH)) {
    html += plain(text.slice(last, match.index));
    const tex = match[1] ?? match[2] ?? match[3] ?? match[4];
    html += typeset(tex.trim(), match[1] != null || match[4] != null);
    last = match.index + match[0].length;
  }
  return html + plain(text.slice(last));
}

/** Does this text contain math that renderRich would typeset? */
export const hasMath = (text) => new RegExp(MATH.source).test(String(text ?? ""));

/**
 * An explanation of an equation opens with the equation itself, as display math
 * ("$$ ... $$" on its own line, one line per equation). Split that off, so it can
 * be shown typeset in place of the text that was highlighted.
 * @param {boolean} partial  the text is still arriving: an equation that has opened
 *   but not closed yet is held back instead of being shown as raw source
 */
export function splitLeadEquation(text, { partial = false } = {}) {
  text = String(text ?? "");
  const unfinished = (s) => /^\s*\$(\$[^$]*\$?)?$/.test(s);
  const lead = text.match(/^\s*((?:\$\$[^$]+?\$\$\s*)+)/);
  if (!lead) return { equation: "", rest: partial && unfinished(text) ? "" : text };
  const rest = text.slice(lead[0].length);
  return { equation: lead[1].trim(), rest: partial && unfinished(rest) ? "" : rest };
}
