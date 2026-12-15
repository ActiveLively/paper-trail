// Author profiles: where someone works, where they were before, what they work on,
// and where to find them online. No AI involved.
//
// Sources: OpenAlex (affiliations, topics, citation counts) and, when the author has
// an ORCID record, the links they listed there themselves (homepage, Twitter, Google
// Scholar). OpenAlex derives affiliations from papers, so they can lag or be wrong;
// the page says where the information comes from.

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

/** Same person's name, allowing for initials and middle names: "G. E. Hinton" ~ "Geoffrey Hinton". */
function sameName(a, b) {
  const x = nameWords(a);
  const y = nameWords(b);
  if (!x.length || !y.length) return false;
  if (x.at(-1) !== y.at(-1)) return false;
  if (x.length === 1 || y.length === 1) return true;
  return x[0] === y[0] || x[0][0] === y[0][0];
}

/** Find the author among the authors of the paper being read: the reliable way to tell namesakes apart. */
async function findInPaper({ name, paperTitle, arxivId, doi }) {
  const dois = [doi, arxivId && `10.48550/arxiv.${arxivId}`].filter(Boolean);
  let work = null;
  for (const d of dois) {
    work = await soft(getJson(withKey(`${OPENALEX}/works/doi:${encodeURIComponent(d)}?select=title,authorships`)));
    if (work?.authorships?.length) break;
    work = null;
  }
  if (!work && paperTitle) {
    const cleaned = paperTitle.replace(/[,:|&()"]+/g, " ").replace(/\s+/g, " ").trim();
    const found = await soft(getJson(withKey(`${OPENALEX}/works?filter=title.search:${encodeURIComponent(cleaned)}&per-page=3&select=title,authorships`)));
    const key = (t) => nameWords(t).join(" ");
    work = (found?.results || []).find((w) => key(w.title) === key(paperTitle)) || null;
  }
  const authorship = (work?.authorships || []).find((a) => sameName(a.author?.display_name, name) || sameName(a.raw_author_name, name));
  return authorship?.author?.id ? shortId(authorship.author.id) : null;
}

async function findByName(name) {
  const found = await getJson(withKey(`${OPENALEX}/authors?search=${encodeURIComponent(name)}&per-page=8`));
  const matches = (found.results || []).filter((a) => sameName(a.display_name, name));
  matches.sort((a, b) => (b.cited_by_count || 0) - (a.cited_by_count || 0));
  return { author: matches[0] || null, namesakes: Math.max(0, matches.length - 1) };
}

/** Links the author put on their own ORCID record. */
async function orcidLinks(orcid) {
  const id = String(orcid || "").replace(/^https?:\/\/orcid\.org\//i, "");
  if (!/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(id)) return [];
  const data = await soft(getJson(`https://pub.orcid.org/v3.0/${id}/researcher-urls`, { timeout: 6000 }));
  return (data?.["researcher-url"] || [])
    .map((entry) => ({ name: entry["url-name"] || "", url: entry.url?.value || "" }))
    .filter((entry) => /^https?:\/\//i.test(entry.url));
}

function classify(url) {
  const host = new URL(url).hostname.replace(/^www\./, "");
  if (/scholar\.google\./.test(host)) return "scholar";
  if (/^(twitter|x)\.com$/.test(host)) return "twitter";
  if (host === "github.com") return "github";
  if (/linkedin\.com$/.test(host)) return "linkedin";
  return "website";
}

function yearRange(years) {
  const sorted = [...years].sort((a, b) => a - b);
  return sorted.length ? (sorted[0] === sorted.at(-1) ? String(sorted[0]) : `${sorted[0]}–${sorted.at(-1)}`) : "";
}

async function buildProfile(author, { byNameOnly, namesakes }) {
  const currentRaw = author.last_known_institutions?.[0] || null;
  const affiliations = (author.affiliations || [])
    .filter((a) => a.institution?.display_name)
    .map((a) => ({ id: a.institution.id, name: a.institution.display_name, type: a.institution.type || "", years: a.years || [] }))
    .sort((a, b) => Math.max(0, ...b.years) - Math.max(0, ...a.years));
  const current = currentRaw
    ? { name: currentRaw.display_name, type: currentRaw.type || "", years: yearRange(affiliations.find((a) => a.id === currentRaw.id)?.years || []) }
    : null;
  const previous = affiliations
    .filter((a) => a.id !== currentRaw?.id)
    .slice(0, 5)
    .map((a) => ({ name: a.name, type: a.type, years: yearRange(a.years) }));

  const links = [];
  const add = (kind, label, url, extra = {}) => {
    if (url && !links.some((l) => l.url === url)) links.push({ kind, label, url, ...extra });
  };
  const fromOrcid = await orcidLinks(author.orcid);
  for (const entry of fromOrcid) {
    const kind = classify(entry.url);
    const label = { scholar: "Google Scholar", twitter: "Twitter / X", github: "GitHub", linkedin: "LinkedIn", website: entry.name || "Website" }[kind];
    add(kind, label, entry.url);
  }
  const twitter = author.ids?.twitter;
  if (twitter) add("twitter", "Twitter / X", /^https?:/.test(twitter) ? twitter : `https://x.com/${String(twitter).replace(/^@/, "")}`);
  // No profile link on record: offer a search for one, and say that it is a search.
  if (!links.some((l) => l.kind === "scholar")) {
    add("scholar", "Find on Google Scholar", `https://scholar.google.com/citations?view_op=search_authors&mauthors=${encodeURIComponent(author.display_name)}`, { search: true });
  }
  if (!links.some((l) => l.kind === "website" || l.kind === "twitter")) {
    const query = `"${author.display_name}" ${currentRaw?.display_name?.replace(/\s*\(.*\)$/, "") || ""} homepage`.trim();
    add("websearch", "Search the web for their homepage", `https://www.google.com/search?q=${encodeURIComponent(query)}`, { search: true });
  }
  if (author.ids?.wikipedia) add("wikipedia", "Wikipedia", author.ids.wikipedia);
  if (author.orcid) add("orcid", "ORCID", author.orcid);
  add("openalex", "OpenAlex", `https://openalex.org/${shortId(author.id)}`);

  return {
    id: shortId(author.id),
    name: author.display_name,
    current,
    previous,
    topics: (author.topics || []).slice(0, 6).map((t) => t.display_name),
    stats: { works: author.works_count ?? null, citations: author.cited_by_count ?? null, hIndex: author.summary_stats?.h_index ?? null },
    links,
    byNameOnly,
    namesakes,
  };
}

/**
 * Look an author up.
 * @param {{name: string, paperTitle?: string, arxivId?: string, doi?: string}} input
 * @returns {Promise<object>} a profile, or {found: false}
 */
export async function lookupAuthor(input) {
  const name = (input.name || "").replace(/\s+/g, " ").trim();
  if (nameWords(name).length < 2) return { found: false, name };

  const idFromPaper = await soft(findInPaper({ ...input, name }));
  if (idFromPaper) {
    const author = await soft(getJson(withKey(`${OPENALEX}/authors/${idFromPaper}`)));
    if (author?.display_name) return { found: true, ...(await buildProfile(author, { byNameOnly: false, namesakes: 0 })) };
  }
  const { author, namesakes } = await findByName(name);
  if (!author) return { found: false, name };
  return { found: true, ...(await buildProfile(author, { byNameOnly: true, namesakes })) };
}
