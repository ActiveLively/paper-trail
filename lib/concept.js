// Looking up a highlighted term: a definition, an explanation, and papers about it.
//
//   With Claude:   Claude defines or explains the term and names papers; every title is
//                  then looked up, and only confirmed ones are presented as real.
//   Without AI:    definitions come from Wiktionary, explanations from the opening of the
//                  best-matching Wikipedia article, and papers from a literature search.

import { searchPapers } from "./refs.js";
import { concept as askClaude, definition as defineWithClaude } from "./ai.js";

const UA = "PaperTrail/0.1 (local paper reader)";

// Wikimedia allows anonymous tools only a few requests in a row. Each lookup below
// costs one request where possible, results are remembered, and after a 429 we stop
// asking until the wait it names has passed.
let coolOffUntil = 0;
const remembered = new Map();

class RateLimited extends Error {
  constructor() {
    super("Wikipedia is limiting requests right now. Try again in half a minute.");
    this.limited = true;
  }
}

async function wikimedia(url) {
  if (Date.now() < coolOffUntil) throw new RateLimited();
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(7000) });
  if (res.status === 429) {
    await res.body?.cancel();
    coolOffUntil = Date.now() + (Number(res.headers.get("retry-after")) || 20) * 1000;
    throw new RateLimited();
  }
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok) throw new Error(`${new URL(url).hostname} responded ${res.status}`);
  return res.json();
}

async function memo(key, work) {
  if (remembered.has(key)) return remembered.get(key);
  const value = await work();
  remembered.set(key, value);
  if (remembered.size > 500) remembered.delete(remembered.keys().next().value);
  return value;
}

const words = (s) => new Set((s || "").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []);

function openingSentences(text, max = 520) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const end = cut.lastIndexOf(". ");
  return end > max * 0.4 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
}

/** The Wikipedia article that best fits the term as this paper uses it (one request). */
function wikipedia({ concept, context, paperTitle, about }) {
  return memo(`wikipedia:${concept.toLowerCase()}|${paperTitle}`, async () => {
    const params = new URLSearchParams({
      action: "query", format: "json", generator: "search", gsrsearch: concept, gsrlimit: "6",
      prop: "extracts|pageprops|info", exintro: "1", explaintext: "1", exlimit: "6", ppprop: "disambiguation", inprop: "url",
    });
    const data = await wikimedia(`https://en.wikipedia.org/w/api.php?${params}`);
    const pages = Object.values(data?.query?.pages || {}).sort((a, b) => a.index - b.index);

    // A page must be about the term itself: its title shares the term's words, or its opening
    // contains the phrase. Among those, prefer the one that shares words with the paper,
    // because "attention" means something else in psychology.
    const term = words(concept);
    const hint = words(`${paperTitle} ${context} ${about || ""}`);
    const ranked = pages
      .filter((page) => page.extract && !("disambiguation" in (page.pageprops || {})))
      // The article about the paper being read is not an explanation of the term.
      .filter((page) => page.title.toLowerCase() !== (paperTitle || "").toLowerCase())
      .map((page, i) => {
        const opening = page.extract.slice(0, 600);
        const title = words(page.title);
        const inTitle = term.size ? [...term].filter((w) => title.has(w)).length / term.size : 0;
        const phrase = `${page.title} ${opening}`.toLowerCase().includes(concept.toLowerCase()) ? 1 : 0;
        const shared = Math.min(5, [...words(`${page.title} ${opening}`)].filter((w) => hint.has(w) && !term.has(w)).length);
        return { page, about: inTitle > 0 || phrase === 1, rank: 3 * inTitle + phrase + 0.25 * shared - 0.3 * i };
      })
      .filter((r) => r.about)
      .sort((a, b) => b.rank - a.rank);
    if (!ranked.length) return null;
    const { page } = ranked[0];
    return { text: openingSentences(page.extract), source: "wikipedia", title: page.title, url: page.fullurl || null };
  });
}

const plain = (html) =>
  (html || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** Dictionary senses from Wiktionary, e.g. "noun: …". */
function wiktionary(term) {
  return memo(`wiktionary:${term.toLowerCase()}`, async () => {
    // "Auto-regressive" is filed under "autoregressive".
    const lower = term.toLowerCase();
    for (const form of new Set([lower, lower.replace(/-/g, "")])) {
      const data = await wikimedia(`https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(form.replace(/ /g, "_"))}`);
      const lines = [];
      for (const entry of (data?.en || []).slice(0, 2)) {
        for (const sense of (entry.definitions || []).map((d) => plain(d.definition)).filter(Boolean).slice(0, 2)) {
          lines.push(`- ${entry.partOfSpeech ? `${entry.partOfSpeech.toLowerCase()}: ` : ""}${sense}`);
        }
      }
      if (lines.length) {
        return { text: lines.join("\n"), source: "wiktionary", title: form, url: `https://en.wiktionary.org/wiki/${encodeURIComponent(form.replace(/ /g, "_"))}` };
      }
    }
    return null;
  });
}

/** Nothing found, or — when `err` says so — the lookup was rate-limited. */
const nothing = (err) => ({ text: "", source: "none", ...(err?.limited ? { limited: true, error: err.message } : {}) });

/**
 * Define a highlighted word or term.
 * With Claude: the sense used in the passage. Without: Wiktionary, then the opening of a Wikipedia article.
 * @param {{concept: string, context: string, paperTitle: string, about: string, useClaude: boolean}} input
 */
export async function defineTerm(input, { ask = defineWithClaude } = {}) {
  if (input.useClaude) return { text: await ask(input), source: "claude" };
  try {
    const fromDictionary = await wiktionary(input.concept);
    if (fromDictionary) return fromDictionary;
    const article = await wikipedia(input);
    return article ? { ...article, text: openingSentences(article.text, 260) } : nothing();
  } catch (err) {
    if (err.limited) return nothing(err);
    throw err;
  }
}

const slim = (ref) => ({
  title: ref.title,
  authors: (ref.authors || []).slice(0, 4),
  year: ref.year || null,
  venue: ref.venue || null,
  arxivId: ref.arxivId || null,
  doi: ref.doi || null,
  openUrl: ref.openUrl || null,
  webUrl: ref.webUrl || null,
  citationCount: ref.citationCount ?? null,
});

/**
 * Explain a highlighted concept and list papers about it.
 * @param {{concept: string, context: string, paperTitle: string, about: string, useClaude: boolean}} input
 * @param {(event: object) => void} emit   called once for the explanation and once for the papers
 * @param {{resolve: (input: object) => Promise<object>, ask?: typeof askClaude}} deps
 */
export async function lookupConcept(input, emit, { resolve, ask = askClaude }) {
  const { concept, useClaude } = input;

  const fromSearch = async () => (await searchPapers(concept).catch(() => [])).map((ref) => ({ ...slim(ref), verified: true }));

  if (!useClaude) {
    await Promise.all([
      wikipedia(input).then((found) => found || nothing(), nothing).then((found) => emit({ type: "explanation", ...found })),
      fromSearch().then((papers) => emit({ type: "papers", papers, source: "search" })),
    ]);
    return;
  }

  let answer;
  try {
    answer = await ask(input);
  } catch (err) {
    emit({ type: "explanation", text: "", source: "error", error: err.message });
    emit({ type: "papers", papers: await fromSearch(), source: "search" });
    return;
  }
  emit({ type: "explanation", text: answer.explanation, source: "claude" });

  // Claude can misremember titles. Look each one up; keep the unconfirmed ones apart.
  const papers = await Promise.all(answer.papers.map(async (p) => {
    const citation = p.firstAuthor ? `${p.firstAuthor}. ${p.title}. ${p.year}` : "";
    const ref = await resolve({ citation, titleGuess: p.title, urls: [] }).catch(() => null);
    if (ref?.found) return { ...slim(ref), why: p.why, verified: true };
    return { title: p.title, authors: p.firstAuthor ? [p.firstAuthor] : [], year: p.year || null, why: p.why, verified: false };
  }));
  if (papers.some((p) => p.verified)) emit({ type: "papers", papers, source: "claude" });
  else emit({ type: "papers", papers: [...(await fromSearch()), ...papers], source: "search" });
}
