// Floating UI that sits above the papers: the hover card for links, the
// "Summarize" button that follows a text selection, and the summary card.
// Everything is positioned in viewport coordinates inside #overlay.

import { h, clamp, truncate, icon } from "./util.js";
import { streamSummary, extractSummary, defineTerm, streamConcept, recordHistory, lookupAuthor, trackAuthor, removeHistory } from "./api.js";
import { renderRich } from "./math.js";

const overlay = document.getElementById("overlay");
const MARGIN = 8;
const SHOW_DELAY = 230;
const HIDE_DELAY = 280;

/**
 * Put `el` next to `rect`: below it when there is room, otherwise above,
 * and cap its height to the space on that side so it never needs to jump.
 */
function placeNear(el, rect, gap = 6) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const below = vh - rect.bottom - gap - MARGIN;
  const above = rect.top - gap - MARGIN;
  // Decide the side once, allowing for content that is still loading, and stick with it.
  el.dataset.side ||= below >= Math.max(el.scrollHeight, 340) || below >= above ? "below" : "above";
  const goBelow = el.dataset.side === "below";
  el.style.left = `${clamp(rect.left, MARGIN, Math.max(MARGIN, vw - el.offsetWidth - MARGIN))}px`;
  el.style.maxHeight = `${Math.max(160, Math.min(560, goBelow ? below : above))}px`;
  if (goBelow) {
    el.style.top = `${rect.bottom + gap}px`;
    el.style.bottom = "auto";
  } else {
    el.style.top = "auto";
    el.style.bottom = `${vh - rect.top + gap}px`;
  }
}

function makeCard(extraClass = "") {
  const kickerText = h("span", { class: "grow" });
  const closeBtn = h("button", { class: "card-close", "aria-label": "Close", title: "Close (Esc)" }, "×");
  const kicker = h("div", { class: "card-kicker" }, kickerText, closeBtn);
  const body = h("div", { class: "card-body" });
  const scroll = h("div", { class: "card-scroll" }, kicker, body);
  const actions = h("div", { class: "card-actions" });
  const el = h("div", { class: `card ${extraClass}`, role: "dialog" }, scroll, actions);
  return { el, kickerText, closeBtn, body, actions };
}

// ---------------------------------------------------------------- hover card

let current = null; // { key, el, pinned, rectFn, api }
let showTimer = 0;
let hideTimer = 0;

function closeCurrent() {
  clearTimeout(hideTimer);
  if (!current) return;
  current.api.alive = false;
  current.el.remove();
  current = null;
}

function scheduleHide() {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (current && !current.pinned) closeCurrent();
  }, HIDE_DELAY);
}

function open(key, rectFn, build, pinned) {
  closeCurrent();
  const parts = makeCard(pinned ? "pinned" : "");
  const api = {
    alive: true,
    body: parts.body,
    actions: parts.actions,
    setKicker: (text) => (parts.kickerText.textContent = text),
    /** Call after content changes size. */
    reflow: () => api.alive && placeNear(parts.el, rectFn()),
    close: () => current?.api === api && closeCurrent(),
  };
  current = { key, el: parts.el, pinned, rectFn, api };
  parts.closeBtn.addEventListener("click", closeCurrent);
  parts.el.addEventListener("mouseenter", () => clearTimeout(hideTimer));
  parts.el.addEventListener("mouseleave", () => current?.el === parts.el && !current.pinned && scheduleHide());
  overlay.append(parts.el);
  build(api);
  api.reflow();
}

export const hoverCard = {
  /** Pointer entered a link. `build(card)` fills the card in. */
  enter(key, rectFn, build) {
    if (current?.pinned) return;
    if (current?.key === key) return clearTimeout(hideTimer);
    clearTimeout(showTimer);
    showTimer = setTimeout(() => open(key, rectFn, build, false), SHOW_DELAY);
  },
  leave(key) {
    clearTimeout(showTimer);
    if (current?.key === key && !current.pinned) scheduleHide();
  },
  /** Clicking a link keeps its card open until dismissed. */
  pin(key, rectFn, build) {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    if (current?.key === key) {
      current.pinned = true;
      current.el.classList.add("pinned");
      return;
    }
    open(key, rectFn, build, true);
  },
  /** A view scrolled: transient cards no longer point at anything. */
  scrolled() {
    clearTimeout(showTimer);
    if (current && !current.pinned) closeCurrent();
  },
  close: closeCurrent,
  get isPinned() {
    return Boolean(current?.pinned);
  },
};

// ---------------------------------------------------------------- selection → summary

let selButton = null;
let selRectFn = null;
let summary = null; // { el, abort }

function hideSelectionButton() {
  selButton?.remove();
  selButton = null;
  selRectFn = null;
}

function placeSelectionButton() {
  if (!selButton || !selRectFn) return;
  const rect = selRectFn();
  if (!rect || (rect.width === 0 && rect.height === 0)) return hideSelectionButton();
  const top = rect.bottom + 6 + selButton.offsetHeight > window.innerHeight - MARGIN ? rect.top - selButton.offsetHeight - 6 : rect.bottom + 6;
  selButton.style.left = `${clamp(rect.right - selButton.offsetWidth, MARGIN, window.innerWidth - selButton.offsetWidth - MARGIN)}px`;
  selButton.style.top = `${clamp(top, MARGIN, window.innerHeight - selButton.offsetHeight - MARGIN)}px`;
}

/** Turn the model's plain text ("- " bullets, blank-line paragraphs) into HTML. */
export function renderSummary(text, streaming) {
  const blocks = [];
  let list = null;
  for (const line of text.split("\n")) {
    const bullet = line.match(/^\s*[-•*]\s+(.*)$/);
    if (bullet) {
      if (!list) blocks.push((list = { items: [] }));
      list.items.push(bullet[1]);
    } else if (line.trim()) {
      list = null;
      blocks.push({ text: line.trim() });
    } else {
      list = null;
    }
  }
  // renderRich escapes the text and typesets any LaTeX in it.
  let html = blocks.map((b) => (b.items ? `<ul>${b.items.map((i) => `<li>${renderRich(i)}</li>`).join("")}</ul>` : `<p>${renderRich(b.text)}</p>`)).join("");
  if (streaming) html += '<span class="caret"></span>';
  return html;
}

function closeSummary() {
  if (!summary) return;
  summary.abort.abort();
  summary.el.remove();
  summary = null;
}

function openSummary(rect, { text, paperTitle, mode, paper }) {
  closeSummary();
  const isExtractive = mode === "extractive";
  const parts = makeCard("summary-card pinned");
  parts.kickerText.textContent = isExtractive ? "Key sentences from your selection" : "Summary of your selection";
  const quote = h("div", { class: "summary-quote", html: renderRich(truncate(text, 220)) });
  const waiting = () => h("div", { class: "skeleton" }, h("i"), h("i"), h("i"));
  const out = h("div", { class: "summary-text" }, waiting());
  const note = h("div", { class: "card-note" });
  parts.body.append(quote, out, note);
  const copyBtn = h("button", { class: "btn", disabled: true }, "Copy");
  const againBtn = h("button", { class: "btn", disabled: true }, "Redo");
  parts.actions.append(copyBtn);
  // The extractive method is deterministic: running it again gives the same sentences.
  if (!isExtractive) parts.actions.append(againBtn);
  overlay.append(parts.el);
  placeNear(parts.el, rect);

  const abort = new AbortController();
  summary = { el: parts.el, abort };
  parts.closeBtn.addEventListener("click", closeSummary);

  let finalText = "";
  const runClaude = async () => {
    finalText = await streamSummary({ text, paperTitle }, (soFar) => {
      out.innerHTML = renderSummary(soFar.replace(/\n\n\[error\][\s\S]*$/, ""), true);
    }, abort.signal);
    out.innerHTML = renderSummary(finalText, false);
    note.textContent = "Written by Claude.";
    recordHistory({ type: "highlight", ...paper, quote: text, summary: finalText, method: "claude" });
  };
  const runExtractive = async () => {
    const result = await extractSummary({ text }, abort.signal);
    out.replaceChildren(h("ul", {}, result.sentences.map((s) => h("li", { html: renderRich(s) }))));
    finalText = result.sentences.join("\n");
    note.textContent = result.method === "none"
      ? "Your selection is too short to rank, so this is all of it. No AI was used."
      : `${result.sentences.length} of ${result.total} sentences, chosen by LexRank and quoted word for word. No AI was used.`;
    if (result.method !== "none") {
      recordHistory({ type: "highlight", ...paper, quote: text, summary: result.sentences.map((s) => `- ${s}`).join("\n"), method: "lexrank" });
    }
  };
  const run = async () => {
    copyBtn.disabled = againBtn.disabled = true;
    note.textContent = "";
    try {
      await (isExtractive ? runExtractive() : runClaude());
      copyBtn.disabled = false;
    } catch (err) {
      if (abort.signal.aborted) return;
      out.innerHTML = err.partial ? renderSummary(err.partial, false) : "";
      out.append(h("p", { class: "summary-error" }, err.message));
    }
    againBtn.disabled = false;
    if (summary?.el === parts.el) placeNear(parts.el, rect);
  };
  copyBtn.addEventListener("click", async () => {
    await navigator.clipboard.writeText(finalText.trim());
    copyBtn.textContent = "Copied";
    setTimeout(() => (copyBtn.textContent = "Copy"), 1400);
  });
  againBtn.addEventListener("click", () => {
    out.replaceChildren(waiting());
    run();
  });
  run();
}

const waitingLines = () => h("div", { class: "skeleton" }, h("i"), h("i"), h("i"));

/** Open a card in the summary slot (one at a time) and return its parts. */
function openSlotCard(rect, kicker) {
  closeSummary();
  const parts = makeCard("summary-card pinned");
  parts.kickerText.textContent = kicker;
  overlay.append(parts.el);
  const abort = new AbortController();
  summary = { el: parts.el, abort };
  parts.closeBtn.addEventListener("click", closeSummary);
  const reflow = () => summary?.el === parts.el && placeNear(parts.el, rect);
  return { ...parts, abort, reflow, alive: () => summary?.el === parts.el };
}

const SOURCE_NOTE = { claude: "Written by Claude for this passage.", wiktionary: "From Wiktionary", wikipedia: "From Wikipedia" };

/** "From Wikipedia: Article ↗" for looked-up text; plain text otherwise. */
function sourceNote(result) {
  if (result.source === "claude") return SOURCE_NOTE.claude;
  if (!result.url) return SOURCE_NOTE[result.source] || "";
  return [`${SOURCE_NOTE[result.source]}: `, h("a", { href: result.url, target: "_blank", rel: "noopener" }, `${result.title} ↗`), ". No AI was used."];
}

function openDefinition(rect, { text, context, about, paperTitle, mode, paper }) {
  const card = openSlotCard(rect, "Definition");
  const out = h("div", { class: "summary-text" }, waitingLines());
  const note = h("div", { class: "card-note" });
  card.body.append(h("h3", { class: "card-title" }, text), out, note);
  card.reflow();

  defineTerm({ concept: text, context, about, paperTitle, mode }, card.abort.signal)
    .then((result) => {
      if (!result.text) {
        out.replaceChildren(h("p", { class: "summary-error" }, result.error || "No dictionary or encyclopedia entry was found for this term."));
        return;
      }
      out.innerHTML = renderSummary(result.text, false);
      note.replaceChildren(...[sourceNote(result)].flat());
      recordHistory({ type: "highlight", ...paper, quote: `Definition: ${text}`, summary: result.text, method: result.source === "claude" ? "claude" : "wikipedia" });
    })
    .catch((err) => {
      if (!card.abort.signal.aborted) out.replaceChildren(h("p", { class: "summary-error" }, err.message));
    })
    .finally(card.reflow);
}

function relatedRow(p, openBeside) {
  const target = p.openUrl || p.webUrl;
  const meta = [
    p.authors?.length ? `${p.authors.slice(0, 2).join(", ")}${p.authors.length > 2 ? ", et al." : ""}` : null,
    p.year,
    p.citationCount ? `${p.citationCount.toLocaleString()} citations` : null,
  ].filter(Boolean).join(" · ");
  const scholar = `https://scholar.google.com/scholar?q=${encodeURIComponent(p.title)}`;
  return h("div", { class: `rel-row ${p.verified ? "" : "unverified"}` },
    target && p.verified
      ? h("button", { class: "rel-title", title: "Open beside the paper you're reading", onclick: () => openBeside(target, { title: p.title }) }, p.title)
      : h("span", { class: "rel-title" }, p.title),
    meta && h("div", { class: "rel-meta" }, meta),
    p.why && h("div", { class: "rel-why" }, p.why),
    !p.verified && h("div", { class: "rel-meta" }, "Couldn't confirm this paper online. ", h("a", { href: scholar, target: "_blank", rel: "noopener" }, "Search Scholar ↗")),
  );
}

function openConcept(rect, { text, context, about, paperTitle, mode, paper, openBeside }) {
  const card = openSlotCard(rect, "Concept");
  const explain = h("div", { class: "summary-text" }, waitingLines());
  const explainNote = h("div", { class: "card-note" });
  const list = h("div", { class: "rel-list" }, waitingLines());
  const listNote = h("div", { class: "card-note" });
  card.body.append(h("h3", { class: "card-title" }, text), explain, explainNote, h("h4", { class: "card-subhead" }, "Related papers"), list, listNote);
  card.reflow();

  const onEvent = (event) => {
    if (!card.alive()) return;
    if (event.type === "explanation") {
      if (event.text) {
        explain.innerHTML = renderSummary(event.text, false);
        explainNote.replaceChildren(...[sourceNote(event)].flat());
        recordHistory({ type: "highlight", ...paper, quote: `Concept: ${text}`, summary: event.text, method: event.source === "claude" ? "claude" : "wikipedia" });
      } else {
        explain.replaceChildren(h("p", { class: "summary-error" }, event.error || "No Wikipedia article matched this term."));
      }
    } else if (event.type === "papers") {
      list.replaceChildren(...(event.papers.length ? event.papers.map((p) => relatedRow(p, openBeside)) : [h("p", { class: "summary-error" }, "No related papers were found.")]));
      listNote.textContent = !event.papers.length ? ""
        : event.source === "claude" ? "Suggested by Claude, then checked against arXiv and Crossref."
        : "Top matches from a literature search, most cited first. No AI was used.";
    } else if (event.type === "error") {
      list.replaceChildren(h("p", { class: "summary-error" }, event.error));
    }
    card.reflow();
  };

  streamConcept({ concept: text, context, about, paperTitle, mode }, onEvent, card.abort.signal).catch((err) => {
    if (card.abort.signal.aborted || !card.alive()) return;
    explain.replaceChildren(h("p", { class: "summary-error" }, err.message));
    list.replaceChildren();
    card.reflow();
  });
}

const PLACE_KIND = { education: "school", company: "company", government: "government lab", facility: "research facility", nonprofit: "nonprofit", healthcare: "hospital" };
const placeLine = (p) => [p.name, PLACE_KIND[p.type], p.years].filter(Boolean).join(" · ");

/** The body of an author profile; also used for the track list in History. */
export function authorDetails(profile) {
  const stats = [
    profile.stats?.works ? `${profile.stats.works.toLocaleString()} papers` : null,
    profile.stats?.citations ? `${profile.stats.citations.toLocaleString()} citations` : null,
    profile.stats?.hIndex ? `h-index ${profile.stats.hIndex}` : null,
  ].filter(Boolean).join(" · ");
  return [
    h("dl", { class: "author-facts" },
      h("dt", {}, "Now at"), h("dd", {}, profile.current ? placeLine(profile.current) : "Not on record"),
      profile.previous?.length ? [h("dt", {}, "Before"), h("dd", {}, profile.previous.map((p) => h("div", {}, placeLine(p))))] : null,
      profile.topics?.length ? [h("dt", {}, "Works on"), h("dd", { class: "author-topics" }, profile.topics.map((t) => h("span", { class: "topic" }, t)))] : null,
    ),
    stats && h("div", { class: "card-meta" }, stats),
    h("div", { class: "author-links" }, (profile.links || []).map((l) =>
      h("a", { class: `btn ${l.search ? "quiet" : ""}`, href: l.url, target: "_blank", rel: "noopener", title: l.search ? "Opens a search; no profile link is on record" : l.url }, `${l.label} ↗`))),
  ];
}

function openAuthor(rect, { name, paperTitle, paper, paperDoi }) {
  const card = openSlotCard(rect, "Author");
  const title = h("h3", { class: "card-title" }, name);
  const body = h("div", {}, waitingLines());
  const note = h("div", { class: "card-note" });
  card.body.append(title, body, note);
  card.reflow();

  lookupAuthor({ name, paperTitle, arxivId: paper?.arxivId || "", doi: paperDoi || "" })
    .then((profile) => {
      if (!card.alive()) return;
      if (!profile.found) {
        body.replaceChildren(h("p", { class: "summary-error" }, `No author record was found for “${name}”.`));
        return;
      }
      title.textContent = profile.name;
      body.replaceChildren(...authorDetails(profile).flat().filter(Boolean));
      note.classList.toggle("warn", profile.byNameOnly);
      note.textContent = profile.byNameOnly
        ? `Matched by name only${profile.namesakes ? `, and ${profile.namesakes} other ${profile.namesakes === 1 ? "author shares" : "authors share"} it` : ""}; this may be a different person. From OpenAlex.`
        : "Matched to this paper's author list. Affiliations are from OpenAlex, which infers them from papers and can lag.";

      let tracked = profile.tracked;
      const trackBtn = h("button", { class: "btn primary" });
      const paint = () => {
        trackBtn.textContent = tracked ? "Tracked ✓" : "Track author";
        trackBtn.title = tracked ? "Click to stop tracking" : "Add to your track list (History → Authors)";
        trackBtn.classList.toggle("primary", !tracked);
      };
      trackBtn.addEventListener("click", async () => {
        trackBtn.disabled = true;
        try {
          if (tracked) await removeHistory("author", profile.id);
          else await trackAuthor({ ...profile, seenIn: paperTitle });
          tracked = !tracked;
          profile.tracked = tracked;
          document.dispatchEvent(new CustomEvent("papertrail:history-changed"));
        } finally {
          trackBtn.disabled = false;
          paint();
        }
      });
      paint();
      card.actions.append(
        trackBtn,
        h("button", { class: "btn", onclick: () => {
          closeSummary();
          document.dispatchEvent(new CustomEvent("papertrail:search", { detail: profile.name }));
        } }, "Find their papers"),
      );
    })
    .catch((err) => {
      if (card.alive()) body.replaceChildren(h("p", { class: "summary-error" }, err.message));
    })
    .finally(card.reflow);
}

export const selection = {
  /**
   * A view reports its current selection (or null when it is cleared).
   * A "term" (a few words) can be defined or looked up; a "passage" can be summarized.
   * @param {{text: string, kind: "term" | "passage", rectFn: () => DOMRect, paperTitle: string, mode: "claude" | "extractive", paper: object, context?: string, about?: string, openBeside: Function} | null} sel
   */
  update(sel) {
    hideSelectionButton();
    if (!sel) return;
    selRectFn = sel.rectFn;
    const action = (label, title, run) => {
      const button = h("button", { class: "sel-action", title }, icon("spark"), label);
      button.addEventListener("click", () => {
        const rect = sel.rectFn();
        hideSelectionButton();
        run(rect, sel);
      });
      return button;
    };
    const noAi = sel.mode === "extractive";
    const termActions = () => [
      action("Define", noAi ? "Look this term up in Wiktionary (no AI)" : "Define this term as the paper uses it", openDefinition),
      action("Explain + related papers", noAi ? "Wikipedia's explanation and a literature search for this term (no AI)" : "Explain this concept and list papers about it", openConcept),
    ];
    const authorAction = () => action("Author", "Who this is: where they work, what they work on, and links (no AI)", openAuthor);
    // A name in the paper's author list is a person; elsewhere a name-like phrase could be either.
    const actions = sel.name
      ? (sel.inAuthors || sel.mode === "off" ? [authorAction()] : [authorAction(), ...termActions()])
      : sel.kind === "term" ? termActions()
      : [noAi
          ? action("Key sentences", "Pick out the key sentences of the highlighted text (no AI)", openSummary)
          : action("Summarize", "Summarize the highlighted text with Claude", openSummary)];
    selButton = h("div", { class: "sel-actions" }, actions);
    // Keep the selection alive while a button is pressed.
    selButton.addEventListener("mousedown", (e) => e.preventDefault());
    overlay.append(selButton);
    placeSelectionButton();
  },
  reposition: placeSelectionButton,
  closeSummary,
};

// ---------------------------------------------------------------- global dismissal

/** Called for a pointer press anywhere outside the cards (including inside papers). */
export function pressedOutside() {
  clearTimeout(showTimer);
  closeCurrent();
}

export function escapePressed() {
  if (current) closeCurrent();
  else if (summary) closeSummary();
  else hideSelectionButton();
}

document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest?.(".card, .sel-actions")) pressedOutside();
});
document.addEventListener("keydown", (e) => e.key === "Escape" && escapePressed());
window.addEventListener("resize", () => {
  current?.api.reflow();
  placeSelectionButton();
});
