// Reading citations: pull a likely title out of a bibliography entry, and
// recognise links that point at papers.

import { squish } from "./util.js";

const tidy = (s) => squish(s).replace(/^[“"'‘]+|[”"'’.,;:]+$/g, "").trim();
const wordCount = (s) => squish(s).split(" ").filter(Boolean).length;
const VENUE_START = /^(in\b|proceedings|proc\.|arxiv|corr\b|vol\.|pp\.|pages\b|journal\b|advances in|technical report|ph\.?d|\(?\d)/i;

/** Remove a leading "[12]" / "12." / "(12)" label from a bibliography entry. */
export function stripLabel(raw) {
  return squish(raw).replace(/^\[[^\]]{1,24}\]\s*/, "").replace(/^\(?\d{1,3}[.)]\s+/, "");
}

/**
 * Best guess at the cited paper's title.
 * @param {string} raw     the entry text
 * @param {string[]} blocks  the entry's parts, when the source marks them up (LaTeXML does)
 */
export function guessTitle(raw, blocks = []) {
  raw = stripLabel(raw);
  const quoted = raw.match(/[“"]([^”"]{12,240})[”"]/);
  if (quoted) return tidy(quoted[1]);

  // LaTeXML marks entries up as: authors / title / venue.
  if (blocks.length >= 2) {
    const candidate = blocks.slice(1).map(squish).find((b) => wordCount(b) >= 2 && !VENUE_START.test(b));
    if (candidate) return tidy(candidate);
  }

  // "Authors (2019). Title. Venue."
  const afterYear = raw.match(/\((?:19|20)\d{2}[a-z]?\)[.,:]?\s+(.+)/);
  // Sentence breaks, but not after initials ("G. E. Hinton").
  const sentences = (s) => s.split(/(?<=[\p{L}\p{N})\]]{2})[.?!]\s+(?=[\p{Lu}\p{N}“"‘'(])/u);
  if (afterYear) {
    const first = sentences(afterYear[1])[0];
    if (wordCount(first) >= 2) return tidy(first);
  }
  // "Authors. Title. Venue, year."
  const parts = sentences(raw);
  const candidate = parts.slice(1).find((p) => wordCount(p) >= 2 && !VENUE_START.test(p));
  return candidate ? tidy(candidate) : "";
}

const PAPER_URL = /arxiv\.org\/(abs|pdf|html)\/|ar5iv\.(labs\.arxiv\.)?org\/|(dx\.)?doi\.org\/10\.|alphaxiv\.org\/(abs|overview)\/|huggingface\.co\/papers\/\d/i;

/** Links we can look up as papers straight from the URL. */
export const isPaperUrl = (url) => PAPER_URL.test(url);

const READABLE_URL = /openreview\.net\/(forum|pdf)|aclanthology\.org\/|proceedings\.(mlr\.press|neurips\.cc)|papers\.nips\.cc|biorxiv\.org\/content|medrxiv\.org\/content|\.pdf($|[?#])/i;

/** Links that are probably papers the reader can open, even without a lookup. */
export const isLikelyReadable = (url) => isPaperUrl(url) || READABLE_URL.test(url);

/**
 * Without AI, the only nickname we can offer is one the title announces
 * itself: "BERT: Pre-training of…" -> "BERT".
 */
export function nicknameFromTitle(title) {
  const m = (title || "").match(/^([^:]{2,24}):\s+\S/);
  if (!m) return null;
  const head = m[1].trim();
  if (head.split(/\s+/).length > 2) return null;
  return /[A-Z].*[A-Z0-9]|^[A-Z][a-z]+$/.test(head) ? head : null;
}
