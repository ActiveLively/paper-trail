// What goes inside a hover card, by kind of link:
//   citation  — a reference to another paper (title, nickname, summary, open beside)
//   internal  — a figure / section / equation / footnote in this paper (preview)
//   external  — any other web link

import { h, truncate, hostOf , aiName } from "./util.js";
import { lookupRef, lookupBrief, recordHistory } from "./api.js";
import { isPaperUrl, isLikelyReadable, nicknameFromTitle } from "./citation.js";
import { renderRich } from "./math.js";
import { openProjectMenu } from "./projects.js";

const skeleton = () => h("div", { class: "skeleton" }, h("i"), h("i"), h("i"));

function firstSentences(text, max = 330) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "));
  return end > max * 0.5 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
}

function metaLine(ref) {
  const parts = [];
  if (ref.authors?.length) {
    const names = ref.authors.slice(0, 3).join(", ");
    parts.push(ref.authors.length > 3 ? `${names}, et al.` : names);
  }
  if (ref.venue) parts.push(truncate(ref.venue, 60));
  if (ref.year) parts.push(String(ref.year));
  if (ref.citationCount) parts.push(`${ref.citationCount.toLocaleString()} citations`);
  return parts.join(" · ");
}

const scholarUrl = (q) => `https://scholar.google.com/scholar?q=${encodeURIComponent(q)}`;

/**
 * @param card  from cards.js
 * @param info  {label, citation, titleGuess, urls, context, jump?}
 * @param env   {app, pane, aiOn}  aiOn: Claude writes the nickname and summary
 */
export function buildCitationCard(card, info, env) {
  card.setKicker(info.kicker || (info.label ? `Reference ${info.label}` : "Reference"));

  const title = h("h3", { class: "card-title" }, info.titleGuess || truncate(info.citation, 150) || hostOf(info.urls?.[0]) || "Reference");
  const chipRow = h("div", { class: "card-row" });
  const meta = h("div", { class: "card-meta" });
  const summaryBox = h("div", {}, skeleton());
  const note = h("div", { class: "card-note" });
  card.body.append(title, chipRow, meta, summaryBox, note);
  if (info.citation) card.body.append(h("p", { class: "card-cite", title: info.citation }, info.citation));

  const openBtn = h("button", { class: "btn primary", disabled: true }, "Open beside");
  const webLink = h("a", { class: "btn", target: "_blank", rel: "noopener" }, "Browser ↗");
  webLink.hidden = true;
  const saveBtn = h("button", { class: "btn", "data-project-menu": true, title: "Add this paper to a project" }, "Project");
  saveBtn.hidden = true;
  card.actions.append(openBtn, webLink, saveBtn);
  if (info.jump) card.actions.append(h("button", { class: "btn", onclick: () => (card.close(), info.jump()) }, "Go to reference"));

  let nickname = null;
  const setNickname = (name) => {
    nickname = name || null;
    chipRow.replaceChildren();
    if (name) chipRow.append(h("span", { class: "chip", title: "What this paper is commonly called" }, h("small", {}, "known as"), name));
    chipRow.hidden = !name;
  };
  // Abstracts and Claude's summaries both carry math as LaTeX; typeset it.
  const setSummary = (text, cls = "") => summaryBox.replaceChildren(text ? h("p", { class: `card-summary ${cls}`, html: renderRich(text) }) : "");

  (async () => {
    let ref;
    try {
      ref = await lookupRef(info);
    } catch {
      ref = { found: false, title: info.titleGuess || "", citation: info.citation, openUrl: info.urls?.[0] || null };
    }
    if (!card.alive) return;

    if (ref.title) title.textContent = ref.title;
    meta.textContent = metaLine(ref);
    meta.hidden = !meta.textContent;

    const wireOpen = () => {
      const target = ref.openUrl || info.urls?.find(isLikelyReadable);
      if (target) {
        openBtn.disabled = false;
        openBtn.onclick = () => {
          card.close();
          env.app.openPaper(target, { after: env.pane, via: info.label || "a citation", title: ref.title, nickname });
        };
      } else {
        openBtn.textContent = "No open copy found";
      }
      const web = ref.webUrl || ref.openUrl || info.urls?.[0] || (ref.title ? scholarUrl(ref.title) : null);
      if (web) {
        webLink.href = web;
        webLink.textContent = ref.webUrl || ref.openUrl || info.urls?.[0] ? "Browser ↗" : "Find on Scholar ↗";
        webLink.hidden = false;
      }
    };
    wireOpen();

    // A paper that was identified and can be opened can be filed in a project.
    const fileUrl = ref.openUrl || ref.webUrl || info.urls?.find(isLikelyReadable);
    if (ref.title && fileUrl) {
      saveBtn.hidden = false;
      saveBtn.onclick = () => openProjectMenu(saveBtn.getBoundingClientRect(), {
        title: ref.title, url: fileUrl, webUrl: ref.webUrl || fileUrl, arxivId: ref.arxivId || "", doi: ref.doi || "",
        authors: ref.authors || [], year: ref.year || null, nickname: nickname || "",
      });
    }

    const fromAbstract = ref.tldr || firstSentences(ref.abstract);
    // Keep what the card ends up showing in the history's index of papers.
    const remember = (summary, source) => {
      if (!summary || !ref.title) return;
      recordHistory({
        type: "summary", summary, source, nickname,
        title: ref.title, authors: ref.authors, year: ref.year, venue: ref.venue, arxivId: ref.arxivId, doi: ref.doi,
        openUrl: ref.openUrl || info.urls?.find(isLikelyReadable), webUrl: ref.webUrl, citedIn: env.pane.title,
      });
    };
    const abstractSource = ref.tldr ? "tldr" : "abstract";
    if (!env.aiOn) {
      setNickname(nicknameFromTitle(ref.title));
      setSummary(fromAbstract);
      remember(fromAbstract, abstractSource);
      note.textContent = fromAbstract
        ? ref.tldr ? "One-line summary from Semantic Scholar." : "From the paper's abstract."
        : ref.found ? "No abstract is available for this paper." : "Couldn't find this reference online.";
      return card.reflow();
    }

    // Show what we have while Claude writes the proper summary.
    if (fromAbstract) setSummary(fromAbstract, "interim");
    chipRow.replaceChildren(h("span", { class: "chip loading" }, "…"));
    note.textContent = "Summarizing…";
    card.reflow();

    try {
      const brief = await lookupBrief(ref, info.context);
      if (!card.alive) return;
      if (!ref.found && brief.title) {
        title.textContent = brief.title;
        ref.title = brief.title;
        wireOpen();
      }
      setNickname(brief.nickname);
      setSummary(brief.summary || fromAbstract);
      note.classList.toggle("warn", brief.basis !== "abstract");
      note.textContent =
        brief.basis === "abstract" ? `Summary by ${aiName()}, from the abstract.`
        : brief.basis === "memory" ? `Summary by ${aiName()} from memory — no abstract was found, so check it before relying on it.`
        : `${aiName()} didn't recognize this reference.`;
      if (brief.summary && brief.basis !== "unknown") remember(brief.summary, brief.basis === "abstract" ? "claude-abstract" : "claude-memory");
      else remember(fromAbstract, abstractSource);
    } catch (err) {
      if (!card.alive) return;
      setNickname(nicknameFromTitle(ref.title));
      setSummary(fromAbstract);
      remember(fromAbstract, abstractSource);
      note.classList.add("warn");
      note.textContent = `${fromAbstract ? "From the abstract. " : ""}AI summary failed: ${truncate(err.message, 140)}`;
    }
    card.reflow();
  })();
}

/**
 * @param info {kind, label, preview?: {head, html}, text?, jump, peek?}
 */
export function buildInternalCard(card, info) {
  card.setKicker(info.kind || "In this paper");
  if (info.label) card.body.append(h("h3", { class: "card-title" }, truncate(info.label, 160)));

  if (info.preview) {
    // Render the target with the paper's own styles, scaled down.
    const frame = h("iframe", { title: "Preview", tabindex: "-1", scrolling: "no" });
    frame.srcdoc = `<!doctype html><html><head>${info.preview.head}<style>
      html{overflow:hidden} body{margin:0 !important;padding:10px 12px !important;max-width:none !important;zoom:.78}
      body>*{margin-top:0 !important;margin-bottom:0 !important}
      img,svg{max-height:260px !important;width:auto !important;max-width:100% !important;display:block;margin:0 auto}
      figure{text-align:center}</style></head><body>${info.preview.html}</body></html>`;
    frame.addEventListener("load", () => {
      const fit = () => {
        const doc = frame.contentDocument;
        if (!doc || !card.alive) return;
        frame.style.height = `${Math.min(280, Math.max(40, Math.ceil(doc.documentElement.scrollHeight * 0.78)))}px`;
        card.reflow();
      };
      fit();
      // Images in the preview change its height once they load.
      for (const img of frame.contentDocument.images) img.addEventListener("load", fit, { once: true });
    });
    card.body.append(h("div", { class: "card-preview" }, frame));
  } else if (info.text) {
    card.body.append(h("p", { class: "card-preview-text" }, info.text));
  }

  if (info.jump) card.actions.append(h("button", { class: "btn primary", onclick: () => (card.close(), info.jump()) }, "Go there"));
  if (info.peek) card.actions.append(h("button", { class: "btn", onclick: () => (card.close(), info.peek()) }, "Show in split view"));
}

/**
 * @param info {url, text}
 */
export function buildExternalCard(card, info, env) {
  if (isPaperUrl(info.url)) {
    return buildCitationCard(card, { kicker: "Linked paper", citation: "", titleGuess: "", urls: [info.url], label: info.text ? `“${truncate(info.text, 40)}”` : "a link" }, env);
  }
  card.setKicker("Link");
  const text = info.text && !/^https?:\/\//i.test(info.text) ? truncate(info.text, 120) : hostOf(info.url);
  card.body.append(h("h3", { class: "card-title" }, text), h("p", { class: "card-url" }, truncate(info.url, 200)));
  card.actions.append(
    h("button", {
      class: `btn ${isLikelyReadable(info.url) ? "primary" : ""}`,
      onclick: () => (card.close(), env.app.openPaper(info.url, { after: env.pane, via: "a link" })),
    }, "Open beside"),
    h("a", { class: "btn", href: info.url, target: "_blank", rel: "noopener" }, "Browser ↗"),
  );
}
