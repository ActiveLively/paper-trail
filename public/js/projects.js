// Projects: named folders that group papers. This module is the small menu for
// putting a paper into projects (from a pane's header or a reference card).
// Browsing projects lives in the History panel.

import { h, clamp, truncate } from "./util.js";
import { getHistory, projectAction } from "./api.js";

const overlay = document.getElementById("overlay");
let menu = null;

const titleKey = (title) => (title || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Is this paper already in the project? Same rule as the server: arXiv ID, else DOI, else title, else link. */
export function findInProject(project, paper) {
  const arxivId = (paper.arxivId || "").replace(/v\d+$/i, "");
  return (project.papers || []).find((p) =>
    (arxivId && p.arxivId === arxivId) ||
    (paper.doi && p.doi && p.doi.toLowerCase() === paper.doi.toLowerCase()) ||
    (titleKey(paper.title) && titleKey(p.title) === titleKey(paper.title)) ||
    (paper.url && p.url === paper.url));
}

const changed = () => document.dispatchEvent(new CustomEvent("papertrail:history-changed"));

export function closeProjectMenu() {
  menu?.remove();
  menu = null;
}

/**
 * Show the "add to project" menu next to `rect`.
 * @param {DOMRect} rect
 * @param {{title: string, url: string, webUrl?: string, arxivId?: string, doi?: string, authors?: string[], year?: number, nickname?: string}} paper
 */
export async function openProjectMenu(rect, paper) {
  closeProjectMenu();
  const list = h("div", { class: "project-list" });
  const input = h("input", { type: "text", placeholder: "New project name", "aria-label": "New project name", maxlength: "80" });
  const form = h("form", { class: "project-new" }, input, h("button", { type: "submit", class: "btn" }, "Create"));
  const el = h("div", { class: "card project-menu", role: "dialog", "aria-label": "Add to project" },
    h("div", { class: "project-menu-head" }, "Add to project", h("span", {}, truncate(paper.title, 60))),
    list,
    form,
  );
  menu = el;
  overlay.append(el);

  const place = () => {
    el.style.left = `${clamp(rect.right - el.offsetWidth, 8, window.innerWidth - el.offsetWidth - 8)}px`;
    const below = rect.bottom + 6;
    el.style.top = `${below + el.offsetHeight > window.innerHeight - 8 ? Math.max(8, rect.top - el.offsetHeight - 6) : below}px`;
  };

  const render = (projects) => {
    if (menu !== el) return;
    list.replaceChildren(...(projects.length
      ? projects.map((project) => {
          const inside = findInProject(project, paper);
          return h("button", { class: "project-row", role: "menuitemcheckbox", "aria-checked": String(Boolean(inside)), onclick: async () => {
            const next = await projectAction(inside
              ? { action: "remove", id: project.id, paperId: inside.id }
              : { action: "add", id: project.id, paper });
            render(next.projects || []);
            changed();
          } },
            h("span", { class: "project-check" }, inside ? "✓" : ""),
            h("span", { class: "project-name" }, project.name),
            h("span", { class: "project-count" }, String(project.papers.length)),
          );
        })
      : [h("p", { class: "project-empty" }, "No projects yet. Name one below to create it with this paper in it.")]));
    place();
  };

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) return input.focus();
    input.value = "";
    const next = await projectAction({ action: "create", name, paper });
    render(next.projects || []);
    changed();
  });

  place();
  try {
    render((await getHistory()).projects || []);
  } catch (err) {
    list.replaceChildren(h("p", { class: "project-empty" }, `Couldn't load your projects: ${err.message}`));
  }
  input.focus({ preventScroll: true });
}

// Close on Escape (before anything behind the menu reacts) and on a press elsewhere.
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && menu) {
    e.stopImmediatePropagation();
    closeProjectMenu();
  }
}, true);
document.addEventListener("pointerdown", (e) => {
  if (menu && !menu.contains(e.target) && !e.target.closest?.("[data-project-menu]")) closeProjectMenu();
}, true);
