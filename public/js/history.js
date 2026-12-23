// The History panel: recent searches, and an index of the papers a summary
// was shown or made for (the server keeps the last ~100).

import { h, truncate, hostOf } from "./util.js";
import { getStatus, getHistory, removeHistory, authorPapers, projectAction, saveSettings } from "./api.js";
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
  let data = { searches: [], papers: [], authors: [], projects: [], settings: {} };
  const openProjects = new Set(); // which projects are expanded
  const homeProjects = document.getElementById("home-projects");
  const projectsButton = document.getElementById("projects-btn");
  let tab = "searches";
  let filter = "";

  const open = (url, opts) => {
    hide();
    app.openPaper(url, opts);
  };

  // ------------------------------------------------------------ rows

  function searchRow(entry, { removable }) {
    const where = /^https?:/i.test(entry.url) ? hostOf(entry.url) : /^local:/.test(entry.url) ? "from your computer" : entry.query;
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
      h("div", { class: `card-note ${author.byNameOnly || author.mixed ? "warn" : ""}` },
        [author.byNameOnly ? "Matched by name only; may be a different person" : null, author.mixed ? "from a record that mixes several people" : null, author.seenIn ? `added from “${truncate(author.seenIn, 50)}”` : null, timeAgo(author.addedAt)].filter(Boolean).join(" · ")),
      h("div", { class: "hist-actions" }, loadPapers("recent", "Latest papers"), loadPapers("cited", "Most cited")),
      papers,
    );
  }

  function projectSection(project) {
    const rows = project.papers.map((paper) => h("div", { class: "hist-row" },
      h("button", { class: "hist-main", onclick: () => open(paper.url, { title: paper.title, nickname: paper.nickname }) },
        h("span", { class: "hist-title" }, paper.title || paper.url),
        h("span", { class: "hist-sub" }, [
          paper.authors?.length ? `${paper.authors.slice(0, 2).join(", ")}${paper.authors.length > 2 ? ", et al." : ""}` : null,
          paper.year,
          paper.arxivId ? "arXiv" : /^local:/.test(paper.url) ? "from your computer" : hostOf(paper.url),
        ].filter(Boolean).join(" · ")),
      ),
      h("button", { class: "hist-remove", title: "Remove from this project", "aria-label": "Remove from this project", onclick: () => update(projectAction({ action: "remove", id: project.id, paperId: paper.id })) }, "×"),
    ));

    // Renaming swaps the title for a text box in place.
    const nameEl = h("span", { class: "map-section-title" }, project.name);
    const rename = h("button", { class: "btn quiet", onclick: () => {
      const box = h("input", { class: "hist-filter", type: "text", value: project.name, maxlength: "80", "aria-label": "Project name" });
      const save = () => (box.value.trim() && box.value.trim() !== project.name ? update(projectAction({ action: "rename", id: project.id, name: box.value.trim() })) : renderPanel());
      box.addEventListener("keydown", (e) => {
        if (e.key === "Enter") save();
        if (e.key === "Escape") {
          e.stopPropagation();
          renderPanel();
        }
      });
      box.addEventListener("blur", save);
      rename.closest(".hist-foot").replaceChildren(box);
      box.focus();
      box.select();
    } }, "Rename");

    const section = h("details", { class: "map-section hist-project" },
      h("summary", {}, nameEl, h("span", { class: "map-count" }, `${project.papers.length} ${project.papers.length === 1 ? "paper" : "papers"}`)),
      h("div", { class: "map-section-body" },
        rows.length ? rows : h("p", { class: "card-note" }, "Empty. Add papers with the folder button on an open paper, or Project on a reference card."),
        h("div", { class: "hist-foot" },
          rows.length > 1 && h("button", { class: "btn", title: "Open these papers side by side (up to six)", onclick: () => {
            hide();
            for (const paper of project.papers.slice(0, 6)) app.openPaper(paper.url, { title: paper.title, nickname: paper.nickname });
          } }, "Open all"),
          rename,
          confirmButton("Delete project", () => update(projectAction({ action: "delete", id: project.id }))),
        ),
      ),
    );
    section.open = openProjects.has(project.id);
    section.addEventListener("toggle", () => (section.open ? openProjects.add(project.id) : openProjects.delete(project.id)));
    return section;
  }

  function newProjectForm() {
    const box = h("input", { class: "hist-filter", type: "text", placeholder: "New project name", "aria-label": "New project name", maxlength: "80" });
    const form = h("form", { class: "project-new" }, box, h("button", { type: "submit", class: "btn" }, "Create"));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (box.value.trim()) update(projectAction({ action: "create", name: box.value.trim() }));
    });
    return form;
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

    if (tab === "projects") {
      return body.replaceChildren(
        newProjectForm(),
        data.projects.length
          ? h("div", { class: "hist-list" }, data.projects.map(projectSection))
          : h("p", { class: "hist-empty" }, "Projects are folders for papers that belong together. Create one here, then add papers with the folder button on an open paper or the Project button on a reference card."),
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
      return body.replaceChildren(h("p", { class: "hist-empty" }, `Hover a citation or summarize a highlight, and the paper is added to this index with its summary. The last ${data.settings.maxPapers || 250} papers are kept; change that in Settings.`));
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

  /** Projects on the welcome screen: one click to see what is in each. */
  function renderHomeProjects() {
    if (!homeProjects) return;
    homeProjects.hidden = !data.projects.length;
    if (homeProjects.hidden) return;
    homeProjects.replaceChildren(
      h("div", { class: "recents-head" },
        h("span", { class: "examples-label" }, "Projects"),
        h("button", { class: "link-btn", onclick: () => show("projects") }, "All projects"),
      ),
      h("div", { class: "home-project-list" }, data.projects.slice(0, 8).map((project) =>
        h("button", { class: "home-project", onclick: () => {
          openProjects.add(project.id);
          show("projects");
        } }, h("b", {}, project.name), h("span", {}, String(project.papers.length))))),
    );
  }

  function render() {
    renderRecents();
    renderHomeProjects();
    if (!panel.hidden) renderPanel();
  }

  async function update(promise) {
    try {
      const next = await promise;
      data = { searches: next.searches || [], papers: next.papers || [], authors: next.authors || [], projects: next.projects || [], settings: next.settings || {} };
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

  button.addEventListener("click", () => (panel.hidden ? show(tab === "projects" ? "searches" : undefined) : hide()));
  projectsButton?.addEventListener("click", () => (!panel.hidden && tab === "projects" ? hide() : show("projects")));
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

  // ------------------------------------------------------------ settings

  const settingsButton = document.getElementById("settings-btn");
  let settingsCard = null;
  const closeSettings = () => {
    settingsCard?.remove();
    settingsCard = null;
  };
  settingsButton?.addEventListener("click", async () => {
    if (settingsCard) return closeSettings();
    await refresh();
    const limit = data.settings.maxPapers || 250;
    const box = h("input", { type: "number", min: "10", max: "5000", step: "10", value: String(limit), id: "setting-max-papers" });
    const status = h("div", { class: "card-note" }, `${data.papers.length} saved now. A smaller number removes the papers you saw longest ago.`);
    const form = h("form", { class: "settings-row" },
      h("label", { for: "setting-max-papers" }, "Papers kept in the summaries index"),
      box,
      h("button", { type: "submit", class: "btn primary" }, "Save"),
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const next = await saveSettings({ maxPapers: Number(box.value) });
        await update(Promise.resolve(next));
        status.classList.remove("warn");
        status.textContent = `Saved. Keeping the last ${data.settings.maxPapers} papers (${data.papers.length} saved now).`;
      } catch (err) {
        status.classList.add("warn");
        status.textContent = err.message;
      }
    });
    // Which AI writes summaries, definitions, explanations and chat replies.
    const providerNote = h("div", { class: "card-note" });
    const providerRow = h("div", { class: "settings-row settings-provider" }, h("span", {}, "AI for summaries and chat"));
    const paintProviders = async () => {
      const { ai } = await getStatus();
      const choices = [{ id: "auto", name: "Auto", available: true, label: "Claude when it is available, otherwise ChatGPT" }, ...(ai.providers || [])];
      const chosen = data.settings.provider || "auto";
      providerRow.replaceChildren(h("span", {}, "AI for summaries and chat"), h("div", { class: "seg", role: "radiogroup" }, choices.map((c) => h("button", {
        type: "button", role: "radio", "aria-checked": String(c.id === chosen), disabled: !c.available,
        title: c.available ? c.label : `Unavailable: ${c.label}`,
        onclick: async () => {
          try {
            await update(saveSettings({ provider: c.id }));
            document.dispatchEvent(new CustomEvent("papertrail:provider-changed"));
            await paintProviders();
          } catch (err) {
            providerNote.textContent = err.message;
          }
        },
      }, c.name))));
      providerNote.textContent = ai.backend
        ? `In use: ${ai.label}.${ai.provider === "openai" ? " The OpenAI path has not been tested by this app's author." : ""}`
        : `No AI available: ${ai.label}.`;
    };
    paintProviders().catch(() => {});
    settingsCard = h("div", { class: "card settings-card", role: "dialog", "aria-label": "Settings" },
      h("div", { class: "project-menu-head" }, "Settings"),
      form,
      status,
      providerRow,
      providerNote,
    );
    document.getElementById("overlay").append(settingsCard);
    const rect = settingsButton.getBoundingClientRect();
    settingsCard.style.top = `${rect.bottom + 6}px`;
    settingsCard.style.left = `${Math.max(8, Math.min(rect.right - settingsCard.offsetWidth, window.innerWidth - settingsCard.offsetWidth - 8))}px`;
    box.focus();
    box.select();
  });
  document.addEventListener("pointerdown", (e) => {
    if (settingsCard && !settingsCard.contains(e.target) && !settingsButton.contains(e.target)) closeSettings();
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && settingsCard) {
      e.stopImmediatePropagation();
      closeSettings();
    }
  }, true);

  // An author was tracked or untracked from a card.
  document.addEventListener("papertrail:history-changed", refresh);

  refresh();
  return { refresh, show, hide };
}
