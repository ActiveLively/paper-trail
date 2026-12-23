// Author profiles: where someone works, where they were before, what they work on,
// and where to find them online. No AI involved.
//
// Sources: OpenAlex (papers, topics, citation counts). Profile links (homepage,
// Google Scholar, Twitter, LinkedIn, GitHub) come from two places, both tied to the
// author's ORCID so a namesake's links are never shown: the links they listed on their
// own ORCID record, and their Wikidata entry when it carries the same ORCID.
//
// OpenAlex's author records are built by machine and go wrong in three ways, each of
// which is handled here rather than passed on:
//   - A co-author's institution gets attached to the wrong person on a paper. Places are
//     therefore counted from the author's own papers, and one seen on a single paper is
//     left out (or shown as a guess when it is all the recent evidence there is).
//   - Several people with the same name are filed as one author. When the lookup starts
//     from a paper, only the papers connected to that paper's co-authors are used.
//   - A name alone picks the wrong person. The other people with that name are returned
//     so the reader can choose.

const UA = "PaperTrail/0.1 (local paper reader)";
const OPENALEX = "https://api.openalex.org";

async function getJson(url, { timeout = 8000, accept = "application/json" } = {}) {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: accept }, signal: AbortSignal.timeout(timeout) });
  if (!res.ok) {
    const err = new Error(`${new URL(url).hostname} responded ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

const withKey = (url) => (process.env.OPENALEX_API_KEY ? `${url}${url.includes("?") ? "&" : "?"}api_key=${encodeURIComponent(process.env.OPENALEX_API_KEY)}` : url);
const soft = (promise) => promise.catch(() => null);
const shortId = (id) => String(id || "").replace(/^https?:\/\/openalex\.org\//i, "");

const nameWords = (name) =>
  (name || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().match(/[a-z]+/g) || [];

/**
 * How well two names agree: 3 when they are the same, 2 when surname and first name are
 * the same words, 1 when only an initial or a short form agrees ("G. E. Hinton" ~
 * "Geoffrey Hinton"), 0 when they differ.
 */
export function nameMatch(a, b) {
  const x = nameWords(a);
  const y = nameWords(b);
  if (!x.length || !y.length) return 0;
  if (x.at(-1) !== y.at(-1)) return 0;
  if (x.length === 1 || y.length === 1) return 1;
  if (x.join(" ") === y.join(" ")) return 3;
  // "Jimmy Ba" ~ "Jimmy Lei Ba" ~ "Lei Jimmy Ba".
  if (x[0] === y[0] || y.slice(0, -1).includes(x[0]) || x.slice(0, -1).includes(y[0])) return 2;
  // An initial stands for any first name that starts with it, and a short form for the long one
  // ("Alex" ~ "Alexander"); two different full first names do not match ("Jian" is not "Jing").
  const [short, long] = x[0].length <= y[0].length ? [x[0], y[0]] : [y[0], x[0]];
  return long.startsWith(short) && (short.length === 1 || short.length >= 3) ? 1 : 0;
}

const PAPER_FIELDS = "id,title,publication_year,cited_by_count,authorships,primary_topic";

/** The paper being read, as OpenAlex has it. */
async function findPaper({ paperTitle, arxivId, doi }) {
  const dois = [doi, arxivId && `10.48550/arxiv.${arxivId}`].filter(Boolean);
  for (const d of dois) {
    const work = await soft(getJson(withKey(`${OPENALEX}/works/doi:${encodeURIComponent(d)}?select=${PAPER_FIELDS}`)));
    if (work?.authorships?.length) return work;
  }
  if (!paperTitle) return null;
  const cleaned = paperTitle.replace(/[,:|&()"]+/g, " ").replace(/\s+/g, " ").trim();
  const found = await soft(getJson(withKey(`${OPENALEX}/works?filter=title.search:${encodeURIComponent(cleaned)}&per-page=3&select=${PAPER_FIELDS}`)));
  const key = (t) => nameWords(t).join(" ");
  return (found?.results || []).find((w) => key(w.title) === key(paperTitle)) || null;
}

/** The author among the authors of the paper being read: the reliable way to tell namesakes apart. */
function authorOnPaper(paper, name) {
  let best = null;
  let bestScore = 0;
  for (const a of paper?.authorships || []) {
    const score = Math.max(nameMatch(a.author?.display_name, name), nameMatch(a.raw_author_name, name));
    if (score > bestScore && a.author?.id) [best, bestScore] = [a, score];
  }
  return best;
}

/** Everyone on record under this name, likeliest first. */
async function candidatesByName(name, paper) {
  const found = await getJson(withKey(`${OPENALEX}/authors?search=${encodeURIComponent(name)}&per-page=12`));
  // Someone cited by a paper usually works in that paper's field.
  const field = paper?.primary_topic?.field?.id;
  const inField = (a) => Boolean(field) && (a.topics || []).slice(0, 8).some((t) => t.field?.id === field);
  // Breadth of work, not raw citations: a record holding one hugely cited paper is usually a stray
  // copy of someone's entry. The name exactly as written counts for more, but does not settle it,
  // since "Geoffrey Hinton" is usually "Geoffrey E. Hinton".
  const weight = (c) => (c.author.summary_stats?.h_index || 0) * (c.match === 3 ? 3 : 1);
  return (found.results || [])
    .map((a) => ({ author: a, match: nameMatch(a.display_name, name), inField: inField(a) }))
    .filter((c) => c.match)
    .sort((a, b) =>
      Number(b.match >= 2) - Number(a.match >= 2) ||
      Number(b.inField) - Number(a.inField) ||
      weight(b) - weight(a) ||
      (b.author.cited_by_count || 0) - (a.author.cited_by_count || 0))
    .map((c) => c.author);
}

const alternative = (a) => ({
  id: shortId(a.id),
  name: a.display_name,
  place: a.last_known_institutions?.[0]?.display_name || "",
  topic: a.topics?.[0]?.display_name || "",
  works: a.works_count ?? null,
});

// ------------------------------------------------------------------ papers

const TEAM_LIMIT = 40; // a paper with more authors than this says little about who works with whom

/**
 * The author's papers: the 200 newest, and for a long career the 200 oldest and the next
 * 200 newest. Papers with dozens of authors are left out: they say nothing about who
 * works with whom, and a physicist's list of them runs to many megabytes.
 * @returns {Promise<{works: object[], count: number}>} count is how many such papers exist
 */
async function worksOf(id) {
  const page = (order, p) => getJson(
    withKey(`${OPENALEX}/works?filter=author.id:${id},authors_count:%3C${TEAM_LIMIT + 1}&sort=publication_year:${order}&per-page=200&page=${p}&select=${PAPER_FIELDS}`),
    { timeout: 9000 });
  const first = await page("desc", 1);
  const count = first.meta?.count || 0;
  const more = await Promise.all([count > 200 ? soft(page("asc", 1)) : null, count > 400 ? soft(page("desc", 2)) : null]);
  const seen = new Set();
  return { count, works: [first, ...more].flatMap((r) => r?.results || []).filter((w) => !seen.has(w.id) && seen.add(w.id)) };
}

/** One paper as it concerns one author: when, where they said they were, and who with. */
function readWork(work, id) {
  const authorships = work?.authorships || [];
  const me = authorships.find((a) => shortId(a.author?.id) === id);
  if (!me) return null;
  return {
    key: nameWords(work.title).join(" "),
    year: work.publication_year || null,
    cites: work.cited_by_count || 0,
    places: (me.institutions || [])
      .filter((i) => i?.id && i.display_name)
      .map((i) => ({ id: shortId(i.id), name: i.display_name, type: i.type || "", lineage: (i.lineage || []).map(shortId) })),
    stated: (me.raw_affiliation_strings || []).find(Boolean) || "",
    coauthors: authorships.map((a) => shortId(a.author?.id)).filter((other) => other && other !== id),
    size: authorships.length,
    topic: work.primary_topic?.display_name || "",
  };
}

/** A preprint and its published version are one paper. */
function mergeCopies(works) {
  const byKey = new Map();
  const out = [];
  for (const w of works) {
    const first = w.key && byKey.get(w.key);
    if (!first) {
      if (w.key) byKey.set(w.key, w);
      out.push(w);
      continue;
    }
    first.year = Math.min(first.year || w.year, w.year || first.year) || null;
    first.cites = Math.max(first.cites, w.cites);
    for (const p of w.places) if (!first.places.some((q) => q.id === p.id)) first.places.push(p);
    first.coauthors = [...new Set([...first.coauthors, ...w.coauthors])];
    first.size = Math.max(first.size, w.size);
    first.topic ||= w.topic;
    first.stated ||= w.stated;
  }
  return out;
}

// A paper where one author has more places than this has usually had every co-author's place attached to them.
const MAX_PLACES = 3;
const usablePlaces = (w) => (w.places.length <= MAX_PLACES ? w.places : []);

/** Group papers that share a co-author, directly or through other papers. */
export function clustersOf(works) {
  const parent = works.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const firstWith = new Map();
  works.forEach((w, i) => {
    if (w.size > TEAM_LIMIT) return;
    for (const c of w.coauthors) {
      if (firstWith.has(c)) parent[find(i)] = find(firstWith.get(c));
      else firstWith.set(c, i);
    }
  });
  const groups = new Map();
  works.forEach((w, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(w);
  });
  return [...groups.values()];
}

/**
 * Is this record several people? Starting from the paper being read (`seed`), gather the papers
 * that are surely the same person's: those linked to it through co-authors, plus groups
 * of papers written at the same places at the same time. The record is mixed when some
 * other group kept publishing from somewhere else during those same years. A group that
 * only starts as the known papers end is left alone: that is what a move looks like.
 * @returns {{works: object[], mixed: boolean, total?: number}} the papers to use
 */
export function sortOutNamesakes(seed, works) {
  if (!works.length && !seed) return { works, mixed: false };
  // With no paper to start from, start from the best-known paper of the largest group:
  // one coherent person, even if a name alone cannot say it is the right one.
  const largest = () => clustersOf(works).sort((a, b) => b.length - a.length)[0].reduce((best, w) => (w.cites > best.cites ? w : best));
  const own = seed ? works.find((w) => w.key && w.key === seed.key) || seed : largest();
  const all = works.includes(own) ? works : [own, ...works];
  const groups = clustersOf(all);
  const core = new Set(groups.find((g) => g.includes(own)));
  let rest = groups.filter((g) => !g.includes(own));

  const seedPlaces = new Set(seed ? usablePlaces(own).map((p) => p.id) : []);
  const dated = (g) => g.filter((w) => w.year && usablePlaces(w).length);
  let perPlace = new Map(); // place -> year -> papers, over the core
  const recount = () => {
    perPlace = new Map();
    for (const w of dated([...core])) {
      for (const p of usablePlaces(w)) {
        if (!perPlace.has(p.id)) perPlace.set(p.id, new Map());
        perPlace.get(p.id).set(w.year, (perPlace.get(p.id).get(w.year) || 0) + 1);
      }
    }
  };
  const papersAt = (id) => [...(perPlace.get(id)?.values() || [])].reduce((a, b) => a + b, 0);
  // Written where the known papers were written, when they were written there.
  const sameTimeAndPlace = (w) => usablePlaces(w).some((p) =>
    (seedPlaces.has(p.id) && Math.abs(w.year - own.year) <= 2) ||
    (papersAt(p.id) >= 3 && [w.year - 1, w.year, w.year + 1].some((y) => perPlace.get(p.id).has(y))));

  recount();
  for (let grew = true; grew;) {
    grew = false;
    for (const g of rest) {
      const placed = dated(g);
      const matching = placed.filter(sameTimeAndPlace).length;
      if (!matching || matching < 0.3 * placed.length) continue;
      for (const w of g) core.add(w);
      rest = rest.filter((other) => other !== g);
      recount();
      grew = true;
      break;
    }
  }

  // Places the known papers name often enough to count (a stray wrong affiliation does not).
  const corePlaced = dated([...core]);
  const home = new Set();
  for (const w of corePlaced) {
    for (const p of usablePlaces(w)) {
      if (seedPlaces.has(p.id) || papersAt(p.id) >= 3 || papersAt(p.id) >= 0.2 * corePlaced.length) for (const id of [p.id, ...p.lineage]) home.add(id);
    }
  }
  const years = [...core].map((w) => w.year).filter(Boolean);
  const first = Math.min(...years);
  const last = Math.max(...years);
  const away = (w) => !usablePlaces(w).some((p) => home.has(p.id) || p.lineage.some((id) => home.has(id)));
  const mixed = rest.some((g) => {
    const elsewhere = dated(g).filter(away);
    if (!elsewhere.length) return false;
    const from = Math.min(...elsewhere.map((w) => w.year));
    const to = Math.max(...elsewhere.map((w) => w.year));
    // Somewhere they were before, or somewhere they are moving to: the same person.
    if (to <= first + 2 || from >= last - 3) return false;
    const during = elsewhere.filter((w) => w.year >= first && w.year <= last);
    const spread = new Set(during.map((w) => w.year)).size;
    // One busy year somewhere else can be a degree or a visit; it takes more than that to be another person.
    return core.size >= 3 ? during.length >= 4 || (during.length >= 3 && spread >= 2) : during.length >= 5;
  });
  return mixed ? { works: all.filter((w) => core.has(w)), mixed, total: all.length } : { works: all, mixed: false };
}

// ------------------------------------------------------------------ places

/** First and last year at a place, ignoring a lone stray paper far from the rest. */
function span(perYear) {
  const years = [...perYear.keys()].sort((a, b) => a - b);
  while (years.length > 1 && perYear.get(years[0]) === 1 && years[1] - years[0] >= 4) years.shift();
  while (years.length > 1 && perYear.get(years.at(-1)) === 1 && years.at(-1) - years.at(-2) >= 4) years.pop();
  return [years[0], years.at(-1)];
}

const yearRange = (from, to) => (from === to ? String(from) : `${from}–${to}`);

/**
 * Where the author has been, from the affiliations printed on their papers.
 * @param {object[]} works  from readWork
 * @param {object|null} seed  the paper being read; its affiliation is always believed
 */
export function placesFrom(works, seed = null) {
  const byId = new Map();
  let affiliated = 0;
  for (const w of works) {
    const places = usablePlaces(w);
    if (!w.year || !places.length) continue;
    affiliated += 1;
    for (const p of places) {
      if (!byId.has(p.id)) byId.set(p.id, { ...p, papers: 0, perYear: new Map() });
      const entry = byId.get(p.id);
      entry.papers += 1;
      entry.perYear.set(w.year, (entry.perYear.get(w.year) || 0) + 1);
    }
  }
  // How many papers it takes to believe a place: two, more for a prolific author, one for someone with a handful of papers.
  const need = affiliated <= 4 ? 1 : Math.min(6, Math.max(2, Math.round(affiliated * 0.015)));
  const trusted = new Set(seed ? usablePlaces(seed).map((p) => p.id) : []);
  let kept = [...byId.values()].filter((e) => e.papers >= need || trusted.has(e.id));
  const doubtful = [...byId.values()].filter((e) => !kept.includes(e));

  // A lab and the university it belongs to are one place: keep whichever is named more often.
  const related = (a, b) => a.lineage.includes(b.id) || b.lineage.includes(a.id);
  kept = kept.filter((e) => !kept.some((o) => o !== e && related(e, o) && (o.papers > e.papers || (o.papers === e.papers && o.lineage.includes(e.id)))));

  for (const e of kept) [e.from, e.to] = span(e.perYear);
  const shape = (e) => ({ name: e.name, type: e.type, years: yearRange(e.from, e.to) });
  if (!kept.length) return { current: null, also: [], previous: [], maybe: null };

  // A place led in a year when it was on about as many of that period's papers as any other.
  // Places that never led are joint appointments or mistakes, and cannot be told apart.
  const around = (e, y) => (e.perYear.get(y - 1) || 0) + (e.perYear.get(y) || 0) + (e.perYear.get(y + 1) || 0);
  for (const y of new Set(kept.flatMap((e) => [...e.perYear.keys()]))) {
    const most = Math.max(...kept.map((e) => around(e, y)));
    for (const e of kept) if (e.perYear.has(y) && around(e, y) >= 0.8 * most) e.led = true;
  }

  const latest = Math.max(...kept.map((e) => e.to));
  const recent = (e) => (e.perYear.get(latest) || 0) + (e.perYear.get(latest - 1) || 0);
  const ranked = [...kept].filter((e) => e.to >= latest - 1).sort((a, b) => recent(b) - recent(a) || b.papers - a.papers);
  const top = ranked[0];
  const also = ranked.slice(1).filter((e) => recent(e) >= Math.max(2, 0.15 * recent(top))).slice(0, 3);
  const previous = kept
    .filter((e) => e.led && e !== top && !also.includes(e))
    .sort((a, b) => b.to - a.to || b.papers - a.papers)
    .slice(0, 5);

  // A single newer paper from somewhere else may be a move, or may be a mistake: offered as a guess.
  let maybe = null;
  for (const w of works) {
    if (!w.year || w.year <= latest || w.places.length !== 1) continue;
    const place = doubtful.find((e) => e.id === w.places[0].id);
    if (place && (!maybe || w.year > maybe.year)) maybe = { name: place.name, type: place.type, year: w.year };
  }

  return {
    current: { ...shape(top), asOf: latest },
    also: also.map(shape),
    previous: previous.map(shape),
    maybe: maybe && { name: maybe.name, type: maybe.type, years: String(maybe.year) },
  };
}

/** What the author record itself says, used only when the papers could not be fetched. */
function placesFromRecord(author) {
  const rows = (author.affiliations || [])
    .filter((a) => a.institution?.display_name && a.years?.length)
    .map((a) => ({ id: a.institution.id, name: a.institution.display_name, type: a.institution.type || "", years: a.years, to: Math.max(...a.years), from: Math.min(...a.years) }))
    // Mostly used for people in huge collaborations, whose records list every member institution.
    .filter((a, _, all) => a.years.length >= 3 || all.length <= 2)
    .sort((a, b) => b.to - a.to || b.years.length - a.years.length);
  const shape = (e) => ({ name: e.name, type: e.type, years: yearRange(e.from, e.to) });
  if (!rows.length) return { current: null, also: [], previous: [], maybe: null };
  return { current: { ...shape(rows[0]), asOf: rows[0].to }, also: [], previous: rows.slice(1, 4).map(shape), maybe: null };
}

function hIndex(counts) {
  const sorted = [...counts].sort((a, b) => b - a);
  let h = 0;
  while (h < sorted.length && sorted[h] >= h + 1) h += 1;
  return h;
}

// ------------------------------------------------------------------ links

/** Links the author put on their own ORCID record. */
async function orcidLinks(orcid) {
  const id = orcidId(orcid);
  if (!id) return [];
  const data = await soft(getJson(`https://pub.orcid.org/v3.0/${id}/researcher-urls`, { timeout: 6000 }));
  return (data?.["researcher-url"] || [])
    .map((entry) => ({ name: entry["url-name"] || "", url: entry.url?.value || "" }))
    .filter((entry) => /^https?:\/\//i.test(entry.url));
}

const orcidId = (orcid) => {
  const id = String(orcid || "").replace(/^https?:\/\/orcid\.org\//i, "");
  return /^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(id) ? id : null;
};

/** Does this ORCID record list one of these papers? Tells whose ORCID a mixed record carries. */
async function orcidHasPaper(orcid, titleKeys) {
  const id = orcidId(orcid);
  if (!id) return false;
  const data = await soft(getJson(`https://pub.orcid.org/v3.0/${id}/works`, { timeout: 8000 }));
  return (data?.group || []).some((g) => (g["work-summary"] || []).some((s) => titleKeys.has(nameWords(s?.title?.title?.value).join(" "))));
}

// Wikidata properties that hold a person's profiles.
const WIKIDATA_LINKS = [
  ["P1960", "scholar", "Google Scholar", (v) => `https://scholar.google.com/citations?user=${encodeURIComponent(v)}`],
  ["P856", "website", "Website", (v) => (/^https?:\/\//i.test(v) ? v : null)],
  ["P2002", "twitter", "Twitter / X", (v) => `https://x.com/${encodeURIComponent(v)}`],
  ["P6634", "linkedin", "LinkedIn", (v) => `https://www.linkedin.com/in/${encodeURIComponent(v)}/`],
  ["P2037", "github", "GitHub", (v) => `https://github.com/${encodeURIComponent(v)}`],
];

/** Profile links from the Wikidata entry that records this exact ORCID, if there is one. */
async function wikidataLinks(orcid) {
  const id = orcidId(orcid);
  if (!id) return [];
  const api = "https://www.wikidata.org/w/api.php?format=json";
  const found = await soft(getJson(`${api}&action=query&list=search&srlimit=1&srsearch=${encodeURIComponent(`haswbstatement:P496=${id}`)}`, { timeout: 6000 }));
  const entity = found?.query?.search?.[0]?.title;
  if (!/^Q\d+$/.test(entity || "")) return [];
  const data = await soft(getJson(`${api}&action=wbgetentities&props=claims&ids=${entity}`, { timeout: 6000 }));
  const claims = data?.entities?.[entity]?.claims || {};
  const links = [];
  for (const [property, kind, label, toUrl] of WIKIDATA_LINKS) {
    // The first statement is the preferred or current one.
    const value = claims[property]?.[0]?.mainsnak?.datavalue?.value;
    const url = typeof value === "string" && value.length < 300 ? toUrl(value) : null;
    if (url) links.push({ kind, label, url });
  }
  return links;
}

function classify(url) {
  const host = new URL(url).hostname.replace(/^www\./, "");
  if (/scholar\.google\./.test(host)) return "scholar";
  if (/^(twitter|x)\.com$/.test(host)) return "twitter";
  if (host === "github.com") return "github";
  if (/linkedin\.com$/.test(host)) return "linkedin";
  return "website";
}

/**
 * @param {object} author  the OpenAlex record
 * @param {boolean} personal  false when the record's ORCID and ids may belong to a namesake
 * @param {string} placeName  where they are, for the homepage search
 */
async function profileLinks(author, personal, placeName) {
  const links = [];
  const sameUrl = (a, b) => a.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/+$/, "") === b.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/+$/, "");
  // One Google Scholar, Twitter, LinkedIn and GitHub link each; up to two websites.
  const add = (kind, label, url, extra = {}) => {
    if (!url || links.some((l) => sameUrl(l.url, url))) return;
    const limit = kind === "website" ? 2 : 1;
    if (["scholar", "twitter", "linkedin", "github", "website"].includes(kind) && links.filter((l) => l.kind === kind && !l.search).length >= limit) return;
    links.push({ kind, label, url, ...extra });
  };

  if (personal) {
    const [fromOrcid, fromWikidata] = await Promise.all([orcidLinks(author.orcid), wikidataLinks(author.orcid)]);
    for (const entry of fromOrcid) {
      const kind = classify(entry.url);
      const label = { scholar: "Google Scholar", twitter: "Twitter / X", github: "GitHub", linkedin: "LinkedIn", website: entry.name || "Website" }[kind];
      add(kind, label, entry.url);
    }
    for (const link of fromWikidata) add(link.kind, link.label, link.url);
    const twitter = author.ids?.twitter;
    if (twitter) add("twitter", "Twitter / X", /^https?:/.test(twitter) ? twitter : `https://x.com/${String(twitter).replace(/^@/, "")}`);
  }

  // Show profiles in a steady order, whichever source they came from.
  const ORDER = ["scholar", "website", "twitter", "linkedin", "github"];
  links.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));

  // No profile on record: offer a search for one, marked as a search.
  const has = (kind) => links.some((l) => l.kind === kind);
  const name = author.display_name;
  if (!has("scholar")) {
    add("scholar", "Find on Google Scholar", `https://scholar.google.com/citations?view_op=search_authors&mauthors=${encodeURIComponent(name)}`, { search: true });
  }
  if (!has("linkedin")) {
    add("linkedin", "Find on LinkedIn", `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(name)}`, { search: true });
  }
  if (!has("website") && !has("twitter")) {
    const query = `"${name}" ${(placeName || "").replace(/\s*\(.*\)$/, "")} homepage`.replace(/\s+/g, " ").trim();
    add("websearch", "Search the web for their homepage", `https://www.google.com/search?q=${encodeURIComponent(query)}`, { search: true });
  }
  if (personal) {
    if (author.ids?.wikipedia) add("wikipedia", "Wikipedia", author.ids.wikipedia);
    if (author.orcid) add("orcid", "ORCID", author.orcid);
  }
  add("openalex", "OpenAlex", `https://openalex.org/${shortId(author.id)}`);
  return links;
}

// ------------------------------------------------------------------ profile

/**
 * @param {object} author  the OpenAlex record
 * @param {{paper?: object, byNameOnly: boolean, others?: object[]}} how
 */
async function buildProfile(author, { paper = null, byNameOnly, others = [] }) {
  const id = shortId(author.id);
  const seed = paper ? readWork(paper, id) : null;
  const fetched = await soft(worksOf(id));
  // Someone whose papers are mostly huge collaborations: the few small ones would mislead.
  const mostlyTeams = fetched && (author.works_count || 0) > 20 && fetched.count < 0.3 * author.works_count;
  const read = mostlyTeams ? [] : mergeCopies((fetched?.works || []).map((w) => readWork(w, id)).filter(Boolean));
  const { works, mixed, total } = sortOutNamesakes(seed, read);

  const places = read.length ? placesFrom(works, seed) : placesFromRecord(author);

  // A mixed record's ORCID belongs to one of the people in it; believe it only if it lists one of this person's papers.
  const titles = new Set(works.map((w) => w.key).filter(Boolean));
  const personal = !mixed || (await orcidHasPaper(author.orcid, titles));
  const links = await profileLinks(author, personal, places.current?.name);

  const topics = mixed
    ? [...works.reduce((count, w) => (w.topic ? count.set(w.topic, (count.get(w.topic) || 0) + 1) : count), new Map())]
      .sort((a, b) => b[1] - a[1]).slice(0, 6).map(([topic]) => topic)
    : (author.topics || []).slice(0, 6).map((t) => t.display_name);
  const stats = mixed
    ? { works: works.length, citations: works.reduce((sum, w) => sum + w.cites, 0), hIndex: hIndex(works.map((w) => w.cites)) }
    : { works: author.works_count ?? null, citations: author.cited_by_count ?? null, hIndex: author.summary_stats?.h_index ?? null };

  const onPaperPlace = seed && (usablePlaces(seed)[0]?.name || seed.stated.replace(/\s+/g, " ").trim().slice(0, 160));
  return {
    id,
    name: author.display_name,
    // What the paper being read prints next to their name: the one fact that is not inferred.
    onPaper: onPaperPlace ? { name: onPaperPlace, type: usablePlaces(seed)[0]?.type || "", years: seed.year ? String(seed.year) : "" } : null,
    current: places.current,
    also: places.also,
    maybe: places.maybe,
    previous: places.previous,
    topics,
    stats,
    links,
    byNameOnly,
    namesakes: others.length,
    others: others.slice(0, 4).map(alternative),
    // Set when the record mixes several people and only part of it was used.
    mixed: mixed ? { used: works.length, total } : null,
    fromPapers: read.length > 0,
  };
}

/**
 * Look an author up.
 * @param {{name: string, paperTitle?: string, arxivId?: string, doi?: string, authorId?: string}} input
 *   `authorId` asks for one particular record (picked from another profile's `others`).
 * @returns {Promise<object>} a profile, or {found: false}
 */
export async function lookupAuthor(input) {
  const name = (input.name || "").replace(/\s+/g, " ").trim();
  if (nameWords(name).length < 2) return { found: false, name };

  const paper = await soft(findPaper(input));
  const chosen = /^A\d+$/.test(input.authorId || "") ? input.authorId : null;

  if (!chosen) {
    const onPaper = authorOnPaper(paper, name);
    if (onPaper) {
      const author = await soft(getJson(withKey(`${OPENALEX}/authors/${shortId(onPaper.author.id)}`)));
      if (author?.display_name) return { found: true, ...(await buildProfile(author, { paper, byNameOnly: false })) };
    }
  }

  const candidates = await candidatesByName(name, paper);
  let author = chosen ? candidates.find((a) => shortId(a.id) === chosen) : candidates[0];
  if (chosen && !author) author = await soft(getJson(withKey(`${OPENALEX}/authors/${chosen}`)));
  if (!author?.display_name) return { found: false, name };
  const others = candidates.filter((a) => a.id !== author.id);
  return { found: true, ...(await buildProfile(author, { byNameOnly: true, others })) };
}
