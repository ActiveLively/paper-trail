// The History panel: recent searches, and an index of the papers a summary
// was shown or made for (the server keeps the last ~100).

import { h, truncate, hostOf } from "./util.js";
import { getHistory, removeHistory, authorPapers } from "./api.js";
import { renderSummary, authorDetails } from "./cards.js";
import { renderRich } from "./math.js";

const SOURCE_LABEL = {
  "claude-abstract": "Written by Claude from the abstract",
  "claude-memory": "Written by Claude from memory — unverified",
  tldr: "Semantic Scholar's one-line summary",
  abstract: "From the paper's abstract",
};

const METHOD_LABEL = {
  claude: "Written by Claude",
  lexrank: "Key sentences (LexRank, no AI)",
  wikipedia: "From Wiktionary or Wikipedia (no AI)",
};

function timeAgo(at) {
  const minutes = Math.round((Date.now() - at) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** A button that asks for a second click before doing something that can't be undone. */
function confirmButton(label, action) {
  let armed = false;
  let timer = 0;
  const button = h("button", { class: "btn quiet" }, label);
  button.addEventListener("click", () => {
    if (armed) return action();
    armed = true;
    button.textContent = "Click again to confirm";
    button.classList.add("danger");
    timer = setTimeout(() => {
      armed = false;
      button.textContent = label;
      button.classList.remove("danger");
    }, 3000);
  });
  button.addEventListener("blur", () => clearTimeout(timer));
  return button;
}

export function initHistory(app) {
  const button = document.getElementById("history-btn");
  const panel = document.getElementById("history");
  const recents = document.getElementById("recents");
  let data = { searches: [], papers: [], authors: [] };
  let tab = "searches";
  let filter = "";

  const open = (url, opts) => {
    hide();
    app.openPaper(url, opts);
  };

  // ------------------------------------------------------------ rows

  function searchRow(entry, { removable }) {
    const where = /^https?:/i.test(entry.url) ? hostOf(entry.url) : entry.query;
    return h("div", { class: "hist-row" },
      h("button", { class: "hist-main", onclick: () => open(entry.url) },
        h("span", { class: "hist-title" }, entry.title || truncate(entry.query || entry.url, 90)),
        h("span", { class: "hist-sub" }, [where, entry.kind === "pdf" ? "PDF" : null, timeAgo(entry.at)].filter(Boolean).join(" · ")),
      ),
      removable && h("button", { class: "hist-remove", title: "Remove from history", "aria-label": "Remove from history", onclick: () => update(removeHistory("search", entry.id)) }, "×"),
    );
  }

  function paperCard(paper) {
    const target = paper.openUrl || paper.webUrl;
    const meta = [
      paper.authors?.length ? `${paper.authors.slice(0, 3).join(", ")}${paper.authors.length > 3 ? ", et al." : ""}` : null,
      paper.venue ? truncate(paper.venue, 50) : null,
      paper.year,
    ].filter(Boolean).join(" · ");

    const card = h("article", { class: "hist-paper" },
      h("div", { class: "hist-paper-head" },
        h("h3", {}, paper.title),
        h("button", { class: "hist-remove", title: "Remove from the index", "aria-label": "Remove from the index", onclick: () => update(removeHistory("paper", paper.id)) }, "×"),
      ),
      paper.nickname && h("div", { class: "card-row" }, h("span", { class: "chip" }, h("small", {}, "known as"), paper.nickname)),
      meta && h("div", { class: "card-meta" }, meta),
    );

    if (paper.summary) {
      card.append(
        h("p", { class: "hist-summary", html: renderRich(paper.summary) }),
        h("div", { class: `card-note ${paper.summarySource === "claude-memory" ? "warn" : ""}` },
          [SOURCE_LABEL[paper.summarySource], paper.citedIn?.length ? `cited in “${truncate(paper.citedIn[0], 60)}”` : null, timeAgo(paper.lastSeen)].filter(Boolean).join(" · ")),
      );
    }

    if (paper.highlights?.length) {
      const count = paper.highlights.length;
      card.append(h("details", { class: "hist-highlights" },
        h("summary", {}, `${count} highlight ${count === 1 ? "summary" : "summaries"}`),
        paper.highlights.map((hl) => h("div", { class: "hist-highlight" },
          h("div", { class: "summary-quote", html: renderRich(hl.quote) }),
          h("div", { class: "summary-text", html: renderSummary(hl.summary, false) }),
          h("div", { class: "card-note" }, `${METHOD_LABEL[hl.method] || METHOD_LABEL.claude} · ${timeAgo(hl.at)}`),
        )),
      ));
    }

    card.append(h("div", { class: "hist-actions" },
      target && h("button", { class: "btn", onclick: () => open(target, { title: paper.title, nickname: paper.nickname }) }, "Open"),
      paper.webUrl && h("a", { class: "btn", href: paper.webUrl, target: "_blank", rel: "noopener" }, "Browser ↗"),
    ));
    return card;
  }

  function authorCard(author) {
    const papers = h("div", { class: "hist-author-papers" });
    const loadPapers = (sort, label) => h("button", { class: "btn", onclick: async (e) => {
      const button = e.currentTarget;
      button.disabled = true;
      papers.replaceChildren(h("p", { class: "card-note" }, "Loading…"));
      try {
        const { papers: list } = await authorPapers(author.id, sort);
        papers.replaceChildren(
          h("div", { class: "card-subhead" }, label),
          ...(list.length ? list.map((p) => h("div", { class: "rel-row" },
            p.openUrl || p.webUrl
              ? h("button", { class: "rel-title", onclick: () => open(p.openUrl || p.webUrl, { title: p.title }) }, p.title)
              : h("span", { class: "rel-title" }, p.title),
            h("div", { class: "rel-meta" }, [p.year, p.venue ? truncate(p.venue, 50) : null, p.citationCount ? `${p.citationCount.toLocaleString()} citations` : null].filter(Boolean).join(" · ")),
          )) : [h("p", { class: "card-note" }, "No papers on record.")]),
        );
      } catch (err) {
        papers.replaceChildren(h("p", { class: "summary-error" }, err.message));
      }
      button.disabled = false;
    } }, label);

    return h("article", { class: "hist-paper" },
      h("div", { class: "hist-paper-head" },
        h("h3", {}, author.name),
        h("button", { class: "hist-remove", title: "Stop tracking", "aria-label": "Stop tracking this author", onclick: () => update(removeHistory("author", author.id)) }, "×"),
      ),
      ...authorDetails(author).flat().filter(Boolean),
      h("div", { class: `card-note ${author.byNameOnly ? "warn" : ""}` },
        [author.byNameOnly ? "Matched by name only; may be a different person" : null, author.seenIn ? `added from “${truncate(author.seenIn, 50)}”` : null, timeAgo(author.addedAt)].filter(Boolean).join(" · ")),
      h("div", { class: "hist-actions" }, loadPapers("recent", "Latest papers"), loadPapers("cited", "Most cited")),
      papers,
    );
  }

  // ------------------------------------------------------------ panel

  function renderPanel() {
    const body = panel.querySelector(".hist-body");
    for (const t of panel.querySelectorAll("[data-tab]")) {
      const count = (data[t.dataset.tab] || []).length;
      t.setAttribute("aria-selected", String(t.dataset.tab === tab));
      t.querySelector(".count").textContent = count ? String(count) : "";
    }

    if (tab === "searches") {
      if (!data.searches.length) {
        return body.replaceChildren(h("p", { class: "hist-empty" }, "Papers you open from the search box will be listed here."));
      }
      return body.replaceChildren(
        h("div", { class: "hist-list" }, data.searches.map((s) => searchRow(s, { removable: true }))),
        h("div", { class: "hist-foot" }, confirmButton("Clear recent searches", () => update(removeHistory("searches")))),
      );
    }

    if (tab === "authors") {
      if (!data.authors.length) {
        return body.replaceChildren(h("p", { class: "hist-empty" }, "Highlight an author's name in a paper and choose Author, then Track author. The people you track are listed here with their affiliation, topics, links and latest papers."));
      }
      return body.replaceChildren(
        h("div", { class: "hist-list" }, data.authors.map(authorCard)),
        h("div", { class: "hist-foot" }, confirmButton("Clear the track list", () => update(removeHistory("authors")))),
      );
    }

    if (!data.papers.length) {
      return body.replaceChildren(h("p", { class: "hist-empty" }, "Hover a citation or summarize a highlight, and the paper is added to this index with its summary. The last 100 papers are kept."));
    }
    const needle = filter.trim().toLowerCase();
    const shown = needle
      ? data.papers.filter((p) => [p.title, p.nickname, p.summary, ...(p.authors || [])].filter(Boolean).join(" ").toLowerCase().includes(needle))
      : data.papers;
    const search = h("input", { class: "hist-filter", type: "search", placeholder: `Filter ${data.papers.length} papers by title, nickname, author or summary`, "aria-label": "Filter the index", value: filter });
    search.addEventListener("input", () => {
      filter = search.value;
      renderPanel();
      const again = panel.querySelector(".hist-filter");
      again.focus();
      again.setSelectionRange(again.value.length, again.value.length);
    });
    body.replaceChildren(
      search,
      shown.length ? h("div", { class: "hist-list" }, shown.map(paperCard)) : h("p", { class: "hist-empty" }, "No papers match that filter."),
      h("div", { class: "hist-foot" }, confirmButton("Clear the index", () => update(removeHistory("papers")))),
    );
  }

  /** The few most recent searches on the welcome screen. */
  function renderRecents() {
    if (!recents) return;
    recents.hidden = !data.searches.length;
    if (recents.hidden) return;
    recents.replaceChildren(
      h("div", { class: "recents-head" },
        h("span", { class: "examples-label" }, "Recent"),
        h("button", { class: "link-btn", onclick: () => show("searches") }, "All history"),
      ),
      ...data.searches.slice(0, 5).map((s) => searchRow(s, { removable: false })),
    );
  }

  function render() {
    renderRecents();
    if (!panel.hidden) renderPanel();
  }

  async function update(promise) {
    try {
      const next = await promise;
      data = { searches: next.searches || [], papers: next.papers || [], authors: next.authors || [] };
    } catch (err) {
      console.error("History request failed", err);
    }
    render();
  }

  const refresh = () => update(getHistory());

  function show(which) {
    if (which) tab = which;
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    renderPanel();
    refresh();
  }

  function hide() {
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
  }

  button.addEventListener("click", () => (panel.hidden ? show() : hide()));
  panel.querySelector(".hist-close").addEventListener("click", hide);
  for (const t of panel.querySelectorAll("[data-tab]")) {
    t.addEventListener("click", () => {
      tab = t.dataset.tab;
      renderPanel();
    });
  }
  document.addEventListener("keydown", (e) => {
    // Esc closes a card first; the panel only when nothing is floating above it.
    if (e.key === "Escape" && !panel.hidden && !document.querySelector("#overlay .card")) hide();
  });

  // An author was tracked or untracked from a card.
  document.addEventListener("papertrail:history-changed", refresh);

  refresh();
  return { refresh, show, hide };
}
