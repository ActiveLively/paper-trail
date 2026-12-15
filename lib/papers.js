// Fetch a paper from a link. arXiv papers come back as HTML (clean citations,
// selectable math); everything else is either a PDF or a web page.

import net from "node:net";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractIds, resolveReference } from "./refs.js";

const UA = "PaperTrail/0.1 (local paper reader)";
const MAX_BYTES = 80 * 1024 * 1024;

// PDFs opened from this computer are copied here (inside data/, which git ignores) so
// they can be reopened from history, projects and notes. Each is named by a hash of its
// contents and referred to as "local:<hash>".
export const UPLOAD_DIR = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "data", "uploads");
const LOCAL_LINK = /^local:([a-f0-9]{40})$/;

export class PaperError extends Error {
  /** @param {{blocked?: boolean}} [options] blocked: the site refuses automated readers, but a browser can open it */
  constructor(message, openUrl, { blocked = false } = {}) {
    super(message);
    this.openUrl = openUrl || null;
    this.blocked = blocked;
  }
}

/**
 * Keep a PDF that was dropped into the app.
 * @param {Buffer} buf  the file's bytes
 * @param {string} name its file name
 * @returns {Promise<{url: string, name: string}>} `url` is the "local:<hash>" link that opens it
 */
export async function saveUpload(buf, name) {
  if (!isPdfBytes(buf)) throw new PaperError("That file isn't a PDF.");
  if (buf.length > MAX_BYTES) throw new PaperError("That PDF is too large to open (over 80 MB).");
  const hash = crypto.createHash("sha1").update(buf).digest("hex");
  // Only the last part of the name, with nothing that could act as a path.
  const cleanName = path.basename(String(name || "document.pdf")).replace(/[\u0000-\u001f]/g, "").slice(0, 200) || "document.pdf";
  await fsp.mkdir(UPLOAD_DIR, { recursive: true });
  await fsp.writeFile(path.join(UPLOAD_DIR, `${hash}.pdf`), buf);
  await fsp.writeFile(path.join(UPLOAD_DIR, `${hash}.json`), JSON.stringify({ name: cleanName, size: buf.length, at: Date.now() }));
  return { url: `local:${hash}`, name: cleanName };
}

async function localPaper(hash) {
  try {
    await fsp.access(path.join(UPLOAD_DIR, `${hash}.pdf`));
  } catch {
    throw new PaperError("That PDF is no longer in this app's folder. Drop the file in again to reopen it.");
  }
  const meta = await fsp.readFile(path.join(UPLOAD_DIR, `${hash}.json`), "utf8").then(JSON.parse, () => ({}));
  return {
    kind: "pdf",
    url: `local:${hash}`,
    pdf: `/api/local/${hash}.pdf`,
    webUrl: "",
    local: true,
    title: String(meta.name || "PDF").replace(/\.pdf$/i, ""),
    formats: ["pdf"],
  };
}

/** Accepts a URL, a bare arXiv ID ("1706.03762", "arXiv:1706.03762v5") or a bare DOI. */
export function normalizeInput(raw) {
  let s = (raw || "").trim().replace(/^<|>$/g, "");
  if (!s) throw new PaperError("Paste a link to a paper, an arXiv ID, or a DOI.");
  const bareArxiv = s.match(/^(?:arxiv\s*:\s*)?(\d{4}\.\d{4,5}|[a-z][a-z\-]+(?:\.[A-Z]{2})?\/\d{7})(v\d+)?$/i);
  if (bareArxiv) return `https://arxiv.org/abs/${bareArxiv[1]}${bareArxiv[2] || ""}`;
  if (/^(doi\s*:\s*)?10\.\d{4,9}\/\S+$/i.test(s)) return `https://doi.org/${s.replace(/^doi\s*:\s*/i, "")}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let url;
  try {
    url = new URL(s);
  } catch {
    throw new PaperError("That doesn't look like a link, an arXiv ID, or a DOI.");
  }
  if (!/^https?:$/.test(url.protocol)) throw new PaperError("Only http and https links can be opened.");
  assertPublicHost(url);
  return url.href;
}

// This server fetches whatever URL the page asks for, so keep it pointed at the
// public web rather than at this machine or the local network.
function assertPublicHost(url) {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const blocked =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    (net.isIPv4(host) && /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host)) ||
    (net.isIPv6(host) && (host === "::1" || host === "::" || /^f[cde]/.test(host)));
  if (blocked) throw new PaperError("Local and private-network addresses can't be opened.");
}

async function fetchChecked(url, { accept, timeout = 30000 } = {}) {
  let current = url;
  for (let hop = 0; hop < 8; hop++) {
    assertPublicHost(new URL(current));
    const res = await fetch(current, {
      redirect: "manual",
      headers: { "User-Agent": UA, Accept: accept || "text/html,application/pdf;q=0.9,*/*;q=0.8" },
      signal: AbortSignal.timeout(timeout),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location"), current).href;
      await res.body?.cancel();
      continue;
    }
    return { res, finalUrl: current };
  }
  throw new PaperError("Too many redirects.", url);
}

async function readBody(res) {
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > MAX_BYTES) throw new PaperError("That file is too large to open (over 80 MB).");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new PaperError("That file is too large to open (over 80 MB).");
  return buf;
}

const isPdfBytes = (buf) => buf.subarray(0, 1024).includes("%PDF-");

// Recently fetched PDFs, so the viewer's request doesn't download them again.
const pdfCache = new Map();
function rememberPdf(url, buf) {
  pdfCache.delete(url);
  pdfCache.set(url, buf);
  while (pdfCache.size > 8) pdfCache.delete(pdfCache.keys().next().value);
}

export async function getPdfBytes(rawUrl) {
  const url = normalizeInput(rawUrl);
  if (pdfCache.has(url)) return pdfCache.get(url);
  const { res } = await fetchChecked(url, { accept: "application/pdf,*/*;q=0.8", timeout: 60000 });
  if (!res.ok) throw new PaperError(`The server hosting this PDF responded ${res.status}.`, url);
  const buf = await readBody(res);
  if (!isPdfBytes(buf)) throw new PaperError("That link did not return a PDF.", url);
  rememberPdf(url, buf);
  return buf;
}

function pdfResult(url, extra = {}) {
  return { kind: "pdf", url, pdf: `/api/pdf?url=${encodeURIComponent(url)}`, ...extra };
}

function decodeHtml(buf, contentType) {
  const fromHeader = contentType?.match(/charset=([\w-]+)/i)?.[1];
  const fromMeta = buf.subarray(0, 2048).toString("latin1").match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1];
  try {
    return new TextDecoder(fromHeader || fromMeta || "utf-8").decode(buf);
  } catch {
    return buf.toString("utf8");
  }
}

function metaContent(html, name) {
  // Attribute order and quoting both vary between sites.
  const tag = html.match(new RegExp(`<meta[^>]+name=["']?${name}["']?(?=[\\s/>])[^>]*>`, "i"))?.[0];
  const m = tag?.match(/content=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  return m ? m[1] ?? m[2] ?? m[3] : null;
}

// Rough size of the body text: words inside paragraphs. A full-text article has
// thousands; a landing page has an abstract's worth.
function paragraphWords(html) {
  let words = 0;
  for (const [, body] of html.matchAll(/<p[\s>]([\s\S]*?)<\/p>/gi)) {
    words += body.replace(/<[^>]+>/g, " ").split(/\s+/).filter(Boolean).length;
  }
  return words;
}

export async function tryArxivHtml(id) {
  for (const [source, url] of [
    ["arxiv", `https://arxiv.org/html/${id}`],
    ["ar5iv", `https://ar5iv.labs.arxiv.org/html/${id}`],
  ]) {
    try {
      const { res, finalUrl } = await fetchChecked(url, { accept: "text/html", timeout: 25000 });
      if (!res.ok) {
        await res.body?.cancel();
        continue;
      }
      // ar5iv sends papers it has not converted back to the arXiv abstract page.
      if (source === "ar5iv" && !/ar5iv/.test(new URL(finalUrl).hostname)) {
        await res.body?.cancel();
        continue;
      }
      const html = decodeHtml(await readBody(res), res.headers.get("content-type"));
      if (!/ltx_document|ltx_page_main/.test(html)) continue;
      return { kind: "html", source, url: finalUrl, html, arxivId: id };
    } catch (err) {
      if (err instanceof PaperError) throw err;
    }
  }
  return null;
}

/**
 * A freely readable copy of a paper whose publisher page is blocked: its arXiv
 * version, or an open-access PDF. Found through the DOI in the link.
 */
async function openCopy(urls, blockedHost) {
  const { doi } = extractIds("", urls);
  if (!doi) return null;
  const publisherUrl = `https://doi.org/${doi}`;
  try {
    let ref = await resolveReference({ urls: [publisherUrl] });
    if (!ref.found) return null;
    if (!ref.arxivId && ref.title) {
      // The DOI record rarely mentions a preprint; look the title up on arXiv as well.
      const byTitle = await resolveReference({ citation: `${(ref.authors || []).slice(0, 3).join(", ")}. ${ref.title}.`, titleGuess: ref.title });
      if (byTitle.found && byTitle.arxivId) ref = { ...ref, arxivId: byTitle.arxivId };
    }
    if (ref.arxivId) {
      const paper = await fetchPaper(`https://arxiv.org/abs/${ref.arxivId}`);
      return { ...paper, publisherUrl, notice: `${blockedHost} can't be read inside the app, so this is the paper's arXiv version. It may differ from the published one.` };
    }
    if (ref.pdfUrl && !new URL(ref.pdfUrl).hostname.endsWith(blockedHost)) {
      const pdfUrl = normalizeInput(ref.pdfUrl);
      await getPdfBytes(pdfUrl);
      return pdfResult(pdfUrl, { webUrl: publisherUrl, publisherUrl, notice: `${blockedHost} can't be read inside the app, so this is an open-access copy from ${new URL(pdfUrl).hostname}.` });
    }
  } catch {
    // No usable copy; the caller reports the block.
  }
  return null;
}

/**
 * Fetch a paper for the reader. Returns {kind: "html"|"pdf", ...}.
 *
 * arXiv papers exist both as a web page and as a PDF. `format` picks one
 * ("html" or "pdf"); without it a link to the PDF opens the PDF and any other
 * link opens the web page. `formats` in the result lists what the reader can
 * switch between.
 */
export async function fetchPaper(rawUrl, { format } = {}) {
  const local = String(rawUrl || "").trim().match(LOCAL_LINK);
  if (local) return localPaper(local[1]);
  const url = normalizeInput(rawUrl);
  const { arxivId } = extractIds("", [url]);
  const version = url.match(/(v\d+)(?:\.pdf)?(?:[?#].*)?$/)?.[1] || "";

  if (arxivId) {
    const id = `${arxivId}${version}`;
    const webUrl = `https://arxiv.org/abs/${id}`;
    const wantsPdf = format === "pdf" || (format !== "html" && /arxiv\.org\/pdf\//i.test(url));
    if (!wantsPdf) {
      const html = await tryArxivHtml(id);
      if (html) return { ...html, webUrl, formats: ["html", "pdf"] };
    }
    const pdfUrl = `https://arxiv.org/pdf/${id}`;
    await getPdfBytes(pdfUrl);
    // Asked for the web page but only a PDF exists: say so by offering no switch.
    return pdfResult(pdfUrl, { arxivId, webUrl, formats: wantsPdf ? ["html", "pdf"] : ["pdf"] });
  }

  let fetched;
  try {
    fetched = await fetchChecked(url);
  } catch (err) {
    if (err instanceof PaperError) throw err;
    throw new PaperError(`Could not reach ${new URL(url).hostname}.`, url);
  }
  const { res, finalUrl } = fetched;
  if (!res.ok) {
    await res.body?.cancel();
    const host = new URL(finalUrl).hostname.replace(/^www\./, "");
    // Publishers often put a "are you a person?" check or a sign-in in front of papers.
    // This reader doesn't try to get past those. Look for a copy that is open instead;
    // failing that, the page still opens fine in an ordinary browser tab.
    const blocked = [401, 403, 429].includes(res.status) || res.headers.has("cf-mitigated");
    if (blocked) {
      const copy = await openCopy([url, finalUrl], host);
      if (copy) return copy;
      throw new PaperError(`${host} only lets people in a browser read this page, so it can't be shown inside the app.`, finalUrl, { blocked: true });
    }
    throw new PaperError(`${host} responded ${res.status}.`, finalUrl);
  }
  const contentType = res.headers.get("content-type") || "";
  const buf = await readBody(res);

  if (/application\/pdf/i.test(contentType) || isPdfBytes(buf)) {
    rememberPdf(finalUrl, buf);
    return pdfResult(finalUrl, { webUrl: finalUrl });
  }
  if (!/html|xml/i.test(contentType)) {
    throw new PaperError("That link is neither a web page nor a PDF.", finalUrl);
  }

  const html = decodeHtml(buf, contentType);

  // A redirect (e.g. from a DOI) may have landed on arXiv after all.
  const landed = extractIds("", [finalUrl]).arxivId;
  if (landed) return fetchPaper(`https://arxiv.org/abs/${landed}`);

  // Landing pages (ACL Anthology, OpenReview, proceedings sites) carry little text
  // and point at the real paper with a citation_pdf_url tag.
  const pdfMeta = metaContent(html, "citation_pdf_url");
  if (pdfMeta && paragraphWords(html) < 1500) {
    const pdfUrl = new URL(pdfMeta, finalUrl).href;
    try {
      await getPdfBytes(pdfUrl);
      return pdfResult(normalizeInput(pdfUrl), { webUrl: finalUrl });
    } catch {
      // fall through and show the page itself
    }
  }

  return { kind: "html", source: "web", url: finalUrl, webUrl: finalUrl, html };
}
