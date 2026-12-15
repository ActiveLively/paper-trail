// Turn a citation ("[12] Vaswani et al. Attention is all you need. NeurIPS 2017")
// into paper metadata, using free scholarly APIs:
//   arXiv        — reliable; abstracts; anything with an arXiv ID opens as HTML
//   Crossref     — reliable; matches raw citation strings; DOIs and venues
//   Semantic Scholar / OpenAlex — best data (TL;DRs, open-access PDFs) but heavily
//                  rate-limited without a key, so they are used opportunistically.
//
// Only citation text, titles and paper IDs are sent to these services.

const UA = "PaperTrail/0.1 (local paper reader)";
const S2_FIELDS = "title,abstract,externalIds,year,venue,tldr,openAccessPdf,authors,citationCount";

// ---------------------------------------------------------------- small helpers

async function getJson(url, { timeout = 8000, headers = {} } = {}) {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json", ...headers }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) {
    const err = new Error(`${new URL(url).hostname} responded ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function getText(url, { timeout = 10000 } = {}) {
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} responded ${res.status}`);
  return res.text();
}

const soft = (promise) => promise.catch(() => null);

const STOPWORDS = new Set("a an the of for and or in on to with via from by at as is are using into its it this that be we our".split(" "));

function tokens(text) {
  return (text || "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/** Fraction of `needle`'s words that appear in `haystack`. */
function containment(needle, haystack) {
  const n = tokens(needle);
  if (!n.length) return 0;
  const h = new Set(tokens(haystack));
  return n.filter((t) => h.has(t)).length / n.length;
}

/** Does a looked-up paper plausibly belong to this citation? */
function matches(candidate, { citation, titleGuess }) {
  const title = candidate?.title;
  const words = tokens(title);
  if (!words.length) return false;
  // When the citation names its authors, one of the paper's first authors must be among them.
  // This is what separates "Long Short-Term Memory" from "Associative Long Short-Term Memory".
  if (citation && candidate.authors?.length) {
    const cited = new Set(tokens(citation));
    const surnames = candidate.authors.slice(0, 3).map((name) => tokens(name).pop()).filter(Boolean);
    if (surnames.length && !surnames.some((s) => cited.has(s))) return false;
  }
  // Both directions, so "Deep learning" does not match "Deep learning for protein folding".
  if (titleGuess && containment(title, titleGuess) >= 0.9 && containment(titleGuess, title) >= 0.75) return true;
  // The title guess can be wrong (odd citation styles); a long title found
  // nearly word for word inside the citation is still a safe match.
  return words.length >= 4 && containment(title, citation) >= 0.9;
}

function stripTags(s) {
  return (s || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function decodeXml(s) {
  return (s || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------- identifiers

const ARXIV_NEW = String.raw`\d{4}\.\d{4,5}`;
const ARXIV_OLD = String.raw`[a-z][a-z\-]+(?:\.[A-Z]{2})?\/\d{7}`;

export function extractIds(text, urls = []) {
  const hay = [text || "", ...urls].join(" ");
  let arxivId = null;
  let doi = null;

  const arxivPatterns = [
    new RegExp(String.raw`arxiv\.org\/(?:abs|pdf|html|e-print)\/(${ARXIV_NEW}|${ARXIV_OLD})`, "i"),
    new RegExp(String.raw`ar5iv(?:\.labs\.arxiv)?\.org\/(?:abs|html)\/(${ARXIV_NEW}|${ARXIV_OLD})`, "i"),
    new RegExp(String.raw`alphaxiv\.org\/(?:abs|overview|pdf)\/(${ARXIV_NEW})`, "i"),
    new RegExp(String.raw`huggingface\.co\/papers\/(${ARXIV_NEW})`, "i"),
    new RegExp(String.raw`10\.48550\/arXiv\.(${ARXIV_NEW}|${ARXIV_OLD})`, "i"),
    new RegExp(String.raw`arXiv\s*:\s*(${ARXIV_NEW}|${ARXIV_OLD})`, "i"),
    new RegExp(String.raw`\babs\/(${ARXIV_NEW}|${ARXIV_OLD})`, "i"),
  ];
  for (const re of arxivPatterns) {
    const m = hay.match(re);
    if (m) {
      arxivId = m[1];
      break;
    }
  }

  const d = hay.match(/\b(10\.\d{4,9}\/[^\s"<>]+)/);
  if (d) {
    const candidate = d[1].replace(/[)\].,;:]+$/, "");
    if (!/^10\.48550\/arxiv\./i.test(candidate)) doi = candidate;
  }
  return { arxivId, doi };
}

// ---------------------------------------------------------------- arXiv

// arXiv asks API users to go slowly; run requests one at a time with a gap.
let arxivQueue = Promise.resolve();
function arxivApi(query) {
  const run = async () => {
    const xml = await getText(`https://export.arxiv.org/api/query?${query}`, { timeout: 12000 });
    await new Promise((r) => setTimeout(r, 400));
    return xml;
  };
  const result = arxivQueue.then(run, run);
  arxivQueue = result.catch(() => {});
  return result;
}

function parseArxivEntries(xml) {
  const entries = [];
  for (const [, body] of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const pick = (tag) => decodeXml(body.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1]);
    const idUrl = pick("id");
    const id = idUrl.match(/abs\/(.+?)(v\d+)?$/)?.[1];
    if (!id) continue;
    entries.push({
      source: "arxiv",
      arxivId: id,
      title: pick("title"),
      abstract: pick("summary"),
      authors: [...body.matchAll(/<name>([\s\S]*?)<\/name>/g)].map((m) => decodeXml(m[1])),
      year: Number(pick("published").slice(0, 4)) || null,
      venue: pick("arxiv:journal_ref") || "arXiv",
      doi: pick("arxiv:doi") || null,
    });
  }
  return entries;
}

async function arxivById(id) {
  const xml = await arxivApi(`id_list=${encodeURIComponent(id)}&max_results=1`);
  return parseArxivEntries(xml)[0] || null;
}

async function arxivByTitle(title, ctx) {
  // Keep every word (the phrase search is exact) but drop punctuation.
  const phrase = title.normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (phrase.split(" ").length < 2) return null;
  const exact = await arxivApi(`search_query=${encodeURIComponent(`ti:"${phrase}"`)}&max_results=4`);
  const hit = parseArxivEntries(exact).find((e) => matches(e, ctx));
  if (hit) return hit;
  // Looser second try: all the distinctive words, in any order.
  const words = tokens(title).slice(0, 8);
  if (words.length < 3) return null;
  const loose = await arxivApi(`search_query=${encodeURIComponent(words.map((w) => `ti:${w}`).join(" AND "))}&max_results=4`);
  return parseArxivEntries(loose).find((e) => matches(e, ctx)) || null;
}

// ---------------------------------------------------------------- Crossref

function fromCrossref(item) {
  if (!item) return null;
  const year = item.issued?.["date-parts"]?.[0]?.[0] || null;
  return {
    source: "crossref",
    title: stripTags(item.title?.[0]),
    authors: (item.author || []).map((a) => [a.given, a.family].filter(Boolean).join(" ") || a.name).filter(Boolean),
    year,
    venue: stripTags(item["container-title"]?.[0]) || null,
    doi: item.DOI || null,
    abstract: stripTags(item.abstract).replace(/^abstract\s*/i, "") || null,
    citationCount: item["is-referenced-by-count"] ?? null,
  };
}

async function crossrefByDoi(doi) {
  const data = await getJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
  return fromCrossref(data.message);
}

async function crossrefByCitation(citation, ctx) {
  const q = encodeURIComponent(citation.slice(0, 400));
  const data = await getJson(`https://api.crossref.org/works?query.bibliographic=${q}&rows=4&select=DOI,title,author,issued,container-title,abstract,is-referenced-by-count`);
  for (const item of data.message?.items || []) {
    const ref = fromCrossref(item);
    if (ref && matches(ref, ctx)) return ref;
  }
  return null;
}

// ---------------------------------------------------------------- Semantic Scholar (opportunistic)

let s2CoolOffUntil = 0;

function fromS2(p) {
  if (!p?.title) return null;
  return {
    source: "semanticscholar",
    title: p.title,
    abstract: p.abstract || null,
    tldr: p.tldr?.text || null,
    authors: (p.authors || []).map((a) => a.name),
    year: p.year || null,
    venue: p.venue || null,
    arxivId: p.externalIds?.ArXiv || null,
    doi: p.externalIds?.DOI && !/^10\.48550\//i.test(p.externalIds.DOI) ? p.externalIds.DOI : null,
    pdfUrl: p.openAccessPdf?.url || null,
    citationCount: p.citationCount ?? null,
  };
}

async function s2(pathAndQuery) {
  if (Date.now() < s2CoolOffUntil) return null;
  const headers = process.env.S2_API_KEY ? { "x-api-key": process.env.S2_API_KEY } : {};
  try {
    return await getJson(`https://api.semanticscholar.org/graph/v1/${pathAndQuery}`, { timeout: 5000, headers });
  } catch (err) {
    if (err.status === 429) s2CoolOffUntil = Date.now() + 30_000;
    return null;
  }
}

async function s2ById(id) {
  return fromS2(await s2(`paper/${encodeURIComponent(id)}?fields=${S2_FIELDS}`));
}

async function s2ByTitle(title, ctx) {
  const data = await s2(`paper/search/match?query=${encodeURIComponent(title)}&fields=${S2_FIELDS}`);
  const ref = fromS2(data?.data?.[0]);
  return ref && matches(ref, ctx) ? ref : null;
}

// ---------------------------------------------------------------- OpenAlex (opportunistic, abstracts for DOI-only papers)

function fromOpenAlex(w) {
  if (!w?.title) return null;
  let abstract = null;
  if (w.abstract_inverted_index) {
    const words = [];
    for (const [word, positions] of Object.entries(w.abstract_inverted_index)) {
      for (const pos of positions) words[pos] = word;
    }
    abstract = words.filter(Boolean).join(" ");
  }
  const location = w.best_oa_location || {};
  return {
    source: "openalex",
    title: w.title,
    abstract,
    authors: (w.authorships || []).map((a) => a.author?.display_name).filter(Boolean),
    venue: w.primary_location?.source?.display_name || null,
    arxivId: extractIds("", [w.doi || "", location.landing_page_url || "", location.pdf_url || ""]).arxivId,
    year: w.publication_year || null,
    doi: w.doi ? w.doi.replace(/^https?:\/\/doi\.org\//i, "") : null,
    pdfUrl: w.best_oa_location?.pdf_url || w.open_access?.oa_url || null,
    citationCount: w.cited_by_count ?? null,
  };
}

async function openAlexByDoi(doi) {
  const key = process.env.OPENALEX_API_KEY ? `&api_key=${encodeURIComponent(process.env.OPENALEX_API_KEY)}` : "";
  const data = await getJson(`https://api.openalex.org/works/doi:${encodeURIComponent(doi)}?select=title,doi,publication_year,abstract_inverted_index,best_oa_location,open_access,cited_by_count${key}`, { timeout: 5000 });
  return fromOpenAlex(data);
}

// ---------------------------------------------------------------- merge + resolve

function merge(...sources) {
  const out = { found: false, sources: [] };
  for (const s of sources) {
    if (!s) continue;
    out.found = true;
    out.sources.push(s.source);
    for (const [key, value] of Object.entries(s)) {
      if (key === "source") continue;
      const empty = out[key] == null || out[key] === "" || (Array.isArray(out[key]) && !out[key].length);
      if (empty && value != null && value !== "" && !(Array.isArray(value) && !value.length)) out[key] = value;
    }
  }
  return out;
}

function finish(ref, { citation, titleGuess, urls }) {
  if (!ref.found) ref.title = titleGuess || null;
  ref.citation = citation || null;
  ref.authors = (ref.authors || []).slice(0, 12);
  // Best place to read it inside the app, and best place to send a browser.
  if (ref.arxivId) ref.openUrl = `https://arxiv.org/abs/${ref.arxivId}`;
  else if (ref.pdfUrl) ref.openUrl = ref.pdfUrl;
  else if (ref.doi) ref.openUrl = `https://doi.org/${ref.doi}`;
  else ref.openUrl = urls?.[0] || null;
  ref.webUrl = ref.arxivId ? `https://arxiv.org/abs/${ref.arxivId}` : ref.doi ? `https://doi.org/${ref.doi}` : ref.openUrl;
  return ref;
}

/**
 * @param {{citation?: string, titleGuess?: string, urls?: string[]}} input
 */
export async function resolveReference(input) {
  const citation = (input.citation || "").replace(/\s+/g, " ").trim();
  const titleGuess = (input.titleGuess || "").replace(/\s+/g, " ").trim();
  const urls = (input.urls || []).filter((u) => /^https?:\/\//i.test(u));
  const ctx = { citation, titleGuess };
  const { arxivId, doi } = extractIds(citation, urls);

  if (arxivId) {
    const [a, s] = await Promise.all([soft(arxivById(arxivId)), s2ById(`arXiv:${arxivId}`)]);
    const ref = merge(a, s);
    if (ref.found) return finish({ ...ref, arxivId }, { citation, titleGuess, urls });
  }

  if (doi) {
    const [c, s] = await Promise.all([soft(crossrefByDoi(doi)), s2ById(`DOI:${doi}`)]);
    let ref = merge(s, c);
    if (ref.found) {
      if (!ref.abstract && !ref.tldr) ref = merge(s, c, await soft(openAlexByDoi(doi)));
      return finish({ ...ref, doi: ref.doi || doi }, { citation, titleGuess, urls });
    }
  }

  if (!citation && !titleGuess) return finish({ found: false }, { citation, titleGuess, urls });

  const [s, a, c] = await Promise.all([
    titleGuess ? s2ByTitle(titleGuess, ctx) : null,
    titleGuess ? soft(arxivByTitle(titleGuess, ctx)) : null,
    soft(crossrefByCitation(citation || titleGuess, ctx)),
  ]);
  return finish(merge(s, a, c), { citation, titleGuess, urls });
}

// ---------------------------------------------------------------- topic search

/**
 * Papers about a topic. Tries Semantic Scholar, then OpenAlex, then arXiv, and
 * puts the most cited first when citation counts are known.
 */
export async function searchPapers(query, limit = 6) {
  const q = (query || "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (!q) return [];
  const encoded = encodeURIComponent(q);
  const finalize = (list) => list.filter(Boolean).map((p) => finish(merge(p), { citation: "", titleGuess: "", urls: [] }));

  let found = finalize(((await s2(`paper/search?query=${encoded}&limit=10&fields=${S2_FIELDS}`))?.data || []).map(fromS2));
  if (found.length < 3) {
    const key = process.env.OPENALEX_API_KEY ? `&api_key=${encodeURIComponent(process.env.OPENALEX_API_KEY)}` : "";
    const select = "title,doi,publication_year,abstract_inverted_index,best_oa_location,open_access,cited_by_count,authorships,primary_location";
    const data = await soft(getJson(`https://api.openalex.org/works?search=${encoded}&per-page=10&select=${select}${key}`, { timeout: 6000 }));
    found = finalize((data?.results || []).map(fromOpenAlex));
  }
  if (found.length < 3) {
    const phrase = q.replace(/[^\p{L}\p{N}\- ]+/gu, " ").trim();
    const xml = await soft(arxivApi(`search_query=${encodeURIComponent(`all:"${phrase}"`)}&sortBy=relevance&max_results=8`));
    found = finalize(xml ? parseArxivEntries(xml) : []);
  }

  const counted = found.filter((p) => p.citationCount != null).length;
  if (counted >= found.length / 2) found.sort((a, b) => (b.citationCount || 0) - (a.citationCount || 0));
  return found.slice(0, limit);
}

// ---------------------------------------------------------------- search by name

/** The fields the page needs to list a paper and open it. */
export const slimRef = (ref) => ({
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

const PAPER_TYPES = new Set(["journal-article", "proceedings-article", "posted-content", "book-chapter", "report", "book", "monograph", "dissertation"]);

async function crossrefByName(q) {
  // "bibliographic" matches titles, author names and years together, so "hinton dropout" works.
  const select = "DOI,title,author,issued,container-title,is-referenced-by-count,type";
  const data = await getJson(`https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(q)}&rows=14&select=${select}`, { timeout: 7000 });
  return (data.message?.items || []).filter((item) => PAPER_TYPES.has(item.type)).map(fromCrossref).filter((r) => r?.title);
}

async function openAlexSearch(q) {
  const key = process.env.OPENALEX_API_KEY ? `&api_key=${encodeURIComponent(process.env.OPENALEX_API_KEY)}` : "";
  const select = "title,doi,publication_year,best_oa_location,open_access,cited_by_count,authorships,primary_location";
  const data = await getJson(`https://api.openalex.org/works?search=${encodeURIComponent(q)}&per-page=25&select=${select}${key}`, { timeout: 7000 });
  return (data?.results || []).map(fromOpenAlex).filter(Boolean);
}

async function arxivByName(q) {
  const phrase = q.normalize("NFKD").replace(/[^\p{L}\p{N}\-]+/gu, " ").trim();
  if (!phrase) return [];
  let entries = parseArxivEntries(await arxivApi(`search_query=${encodeURIComponent(`ti:"${phrase}"`)}&sortBy=relevance&max_results=8`));
  const words = tokens(q).slice(0, 6);
  if (entries.length < 3 && words.length) {
    // The exact phrase wasn't in a title. Ask for papers where every word is in the
    // title or among the authors, so a surname can stand in for part of the title.
    const each = words.map((w) => `(ti:${w} OR au:${w})`).join(" AND ");
    const loose = parseArxivEntries(await arxivApi(`search_query=${encodeURIComponent(each)}&sortBy=relevance&max_results=10`));
    entries = [...entries, ...loose];
  }
  return entries;
}

/** The most cited papers by an author, optionally about a topic. */
async function openAlexByAuthor(authorWords, topicWords) {
  const key = process.env.OPENALEX_API_KEY ? `&api_key=${encodeURIComponent(process.env.OPENALEX_API_KEY)}` : "";
  const select = "title,doi,publication_year,best_oa_location,open_access,cited_by_count,authorships,primary_location";
  const topic = topicWords.length ? `&search=${encodeURIComponent(topicWords.join(" "))}` : "";
  const filter = `raw_author_name.search:${encodeURIComponent(authorWords.join(" "))}`;
  const data = await getJson(`https://api.openalex.org/works?filter=${filter}${topic}&sort=cited_by_count:desc&per-page=12&select=${select}${key}`, { timeout: 7000 });
  return (data?.results || []).map(fromOpenAlex).filter(Boolean);
}

/** Merge copies of the same paper and score each against the query words. */
function rankPapers(refs, wanted) {
  // The same paper often appears as a preprint and as a published article.
  const groups = new Map();
  for (const ref of refs) {
    const k = tokens(ref.title).join(" ");
    if (!k) continue;
    groups.set(k, [...(groups.get(k) || []), ref]);
  }

  return [...groups.entries()].map(([k, copies]) => {
    // Every author from every copy, before the list is trimmed for display.
    const authors = [...new Set(copies.flatMap((r) => r.authors || []))];
    const paper = finish(merge(...copies), { citation: "", titleGuess: "", urls: [] });
    paper.citationCount = Math.max(0, ...copies.map((r) => r.citationCount || 0)) || null;

    const inTitle = new Set(k.split(" "));
    const byTitle = new Set(wanted.filter((w) => inTitle.has(w) || k.includes(w)));
    // A query word names an author when it is one of the words of their name. The last
    // word may still be being typed, so it also matches the start of a name.
    const matchedAuthors = [];
    const byAuthor = new Set();
    for (const name of authors) {
      const parts = tokens(name);
      const hits = wanted.filter((w, i) => parts.includes(w) || (i === wanted.length - 1 && w.length >= 3 && parts.some((part) => part.startsWith(w))));
      if (hits.length) {
        matchedAuthors.push(name);
        for (const w of hits) byAuthor.add(w);
      }
    }
    const covered = wanted.length ? wanted.filter((w) => byTitle.has(w) || byAuthor.has(w)).length / wanted.length : 0;
    paper.authorWords = wanted.filter((w) => byAuthor.has(w) && !byTitle.has(w));

    // A whole title typed out (apart from any author names) should win outright. A single
    // word ("resnet") is a name, not a title; there the most cited paper is the likelier target.
    const titleWords = wanted.filter((w) => !paper.authorWords.includes(w));
    const exact = titleWords.length && k === titleWords.join(" ") ? (titleWords.length >= 3 ? 3 : 0.5) : 0;
    paper.matchedAuthors = matchedAuthors.slice(0, 3);
    // How much of the query the paper accounts for matters most; citations order the rest.
    paper.rank = exact + 4 * covered + 0.4 * (paper.authorWords.length / (wanted.length || 1)) + 0.5 * Math.log10(1 + (paper.citationCount || 0));
    return paper;
  }).sort((a, b) => b.rank - a.rank);
}

/**
 * Find papers by what someone remembers: words from the title, authors' names, or both
 * ("vaswani attention", "hinton dropout"). Asks Semantic Scholar, arXiv and Crossref
 * together, merges copies of the same paper, and ranks by how much of the query the
 * title and authors account for, then by citations.
 */
export async function findPapers(query, { limit = 8, deep = false } = {}) {
  const q = (query || "").replace(/\s+/g, " ").trim().slice(0, 200);
  if (q.length < 3) return [];
  const [fromScholar, fromArxiv, fromCrossrefList, fromOpenAlexList] = await Promise.all([
    s2(`paper/search?query=${encodeURIComponent(q)}&limit=10&fields=${S2_FIELDS}`).then((d) => (d?.data || []).map(fromS2).filter(Boolean)),
    soft(arxivByName(q)).then((r) => r || []),
    soft(crossrefByName(q)).then((r) => r || []),
    // OpenAlex knows citation counts for almost everything, but without a key it allows
    // only about a hundred searches a day, so it is kept for searches the reader submits.
    deep ? soft(openAlexSearch(q)).then((r) => r || []) : [],
  ]);

  const wanted = tokens(q);
  const refs = [...fromScholar, ...fromArxiv, ...fromOpenAlexList, ...fromCrossrefList];
  let papers = rankPapers(refs, wanted);

  if (deep) {
    // Which query words turned out to be author names? Ask for that author's most cited
    // papers on the remaining words, which finds the well-known paper even when the first
    // pass only surfaced their lesser ones.
    const authorWords = wanted.filter((w) => papers.slice(0, 12).some((p) => p.authorWords.includes(w)));
    if (authorWords.length) {
      const topicWords = wanted.filter((w) => !authorWords.includes(w));
      const byAuthor = (await soft(openAlexByAuthor(authorWords, topicWords))) || [];
      if (byAuthor.length) papers = rankPapers([...byAuthor, ...refs], wanted);
    }
  }
  return papers.slice(0, limit);
}

/** An author's papers from OpenAlex, newest first or most cited first. */
export async function papersByAuthor(authorId, { sort = "recent", limit = 6 } = {}) {
  const id = String(authorId || "").replace(/^https?:\/\/openalex\.org\//i, "");
  if (!/^A\d+$/.test(id)) return [];
  const key = process.env.OPENALEX_API_KEY ? `&api_key=${encodeURIComponent(process.env.OPENALEX_API_KEY)}` : "";
  const select = "title,doi,publication_year,best_oa_location,open_access,cited_by_count,authorships,primary_location";
  const order = sort === "cited" ? "cited_by_count:desc" : "publication_date:desc";
  const data = await getJson(`https://api.openalex.org/works?filter=author.id:${id}&sort=${order}&per-page=${limit}&select=${select}${key}`, { timeout: 8000 });
  return (data?.results || []).map(fromOpenAlex).filter(Boolean).map((ref) => slimRef(finish(merge(ref), { citation: "", titleGuess: "", urls: [] })));
}
