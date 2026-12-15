// The box in the top bar. It takes either something that identifies a paper
// outright (a link, an arXiv ID, a DOI), which opens straight away, or a name,
// which is searched for and offered as a list to pick from.

import { h, truncate, hostOf } from "./util.js";
import { searchPapers } from "./api.js";

const TYPING_PAUSE = 350;

/** A link, arXiv ID or DOI: something to open rather than search for. */
function isDirect(value) {
  const s = value.trim();
  return (
    /^(https?:\/\/|www\.)/i.test(s) ||
    /^local:[a-f0-9]{40}$/.test(s) ||
    /^(arxiv\s*:\s*)?\d{4}\.\d{4,5}(v\d+)?$/i.test(s) ||
    /^[a-z][a-z-]+(\.[A-Z]{2})?\/\d{7}(v\d+)?$/.test(s) ||
    /^(doi\s*:\s*)?10\.\d{4,9}\/\S+$/i.test(s) ||
    /^[^\s/]+\.[a-z]{2,}\/\S*$/i.test(s)
  );
}

export function initSearch({ form, input, list, openPaper }) {
  let results = [];
  let active = -1;
  let request = 0; // newest search wins; older answers are dropped
  let timer = 0;
  let status = ""; // line under the results

  const hide = () => {
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
  };

  const choose = (paper) => {
    hide();
    input.value = "";
    input.blur();
    openPaper(paper.openUrl || paper.webUrl, { title: paper.title });
  };

  function render() {
    const rows = results.map((paper, i) => {
      const where = paper.arxivId ? "arXiv" : hostOf(paper.openUrl || paper.webUrl || "");
      // Lead with the first two authors, and make sure an author the search matched is shown.
      const shown = [...new Set([...(paper.authors || []).slice(0, 2), ...(paper.matchedAuthors || [])])].slice(0, 4);
      const more = (paper.authors || []).length > shown.length || (paper.authors || []).length >= 4;
      const authors = shown.length ? h("span", {}, shown.flatMap((name, n) => [n ? ", " : "", paper.matchedAuthors?.includes(name) ? h("b", {}, name) : name]), more ? ", et al." : "") : null;
      const rest = [
        paper.year,
        paper.venue && paper.venue !== "arXiv" ? truncate(paper.venue, 40) : null,
        paper.citationCount ? `${paper.citationCount.toLocaleString()} citations` : null,
        where,
      ].filter(Boolean).join(" · ");
      const row = h("button", { type: "button", class: "suggest-row", role: "option", "aria-selected": String(i === active) },
        h("span", { class: "suggest-title" }, paper.title),
        h("span", { class: "suggest-meta" }, authors, authors && rest ? " · " : "", rest),
      );
      row.addEventListener("click", () => choose(paper));
      row.addEventListener("mousemove", () => {
        if (active === i) return;
        active = i;
        for (const [j, el] of [...list.querySelectorAll(".suggest-row")].entries()) el.setAttribute("aria-selected", String(j === i));
      });
      return row;
    });
    list.replaceChildren(...rows, status ? h("div", { class: "suggest-status" }, status) : "");
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
    list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }

  async function search(query, deep) {
    const mine = ++request;
    status = results.length ? "Searching…" : `Searching for “${truncate(query, 40)}”…`;
    render();
    try {
      const { papers } = await searchPapers(query, deep);
      if (mine !== request) return;
      results = papers.filter((p) => p.openUrl || p.webUrl);
      active = -1;
      status = !results.length ? `No papers found for “${truncate(query, 40)}”. Try more of the title.`
        : deep ? "Best match on title and authors first, then most cited." : "Press Enter to search more widely and rank by citations.";
    } catch (err) {
      if (mine !== request) return;
      status = `Search failed: ${truncate(err.message, 100)}`;
    }
    render();
  }

  input.addEventListener("input", () => {
    clearTimeout(timer);
    const query = input.value.trim();
    if (query.length < 3 || isDirect(query)) {
      request++;
      results = [];
      return hide();
    }
    timer = setTimeout(() => search(query, false), TYPING_PAUSE);
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") return hide();
    if (list.hidden || !results.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + results.length + (active < 0 && e.key === "ArrowUp" ? 1 : 0)) % results.length;
      render();
    }
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    clearTimeout(timer);
    const query = input.value.trim();
    if (!query) return input.focus();
    if (isDirect(query)) {
      hide();
      input.value = "";
      input.blur();
      return openPaper(query);
    }
    if (!list.hidden && active >= 0 && results[active]) return choose(results[active]);
    if (query.length < 3) return;
    // A name: look further afield and let the reader pick.
    search(query, true);
  });

  // e.g. "Find their papers" on an author card.
  document.addEventListener("papertrail:search", (e) => {
    const query = String(e.detail || "").trim();
    if (!query) return;
    input.value = query;
    input.focus();
    results = [];
    search(query, true);
  });

  input.addEventListener("focus", () => {
    if (results.length && input.value.trim().length >= 3 && !isDirect(input.value)) render();
  });
  // Keep the box focused while a row is pressed, so the click lands before the list closes.
  list.addEventListener("mousedown", (e) => e.preventDefault());
  document.addEventListener("pointerdown", (e) => {
    if (!form.contains(e.target)) hide();
  });
}
