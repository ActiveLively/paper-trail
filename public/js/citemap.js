// The citation map: a paper's sections, the paragraphs in each that cite other
// work (its "topics"), and the papers cited under each topic.
//
// The structure is read straight from the page. With Summaries set to Claude,
// opening a section also asks Claude for a short title and one-line summary of
// each topic; otherwise a topic is labelled with its own first sentence.

import { h, truncate , aiName } from "./util.js";
import { getTopics } from "./api.js";
import { renderRich } from "./math.js";

/**
 * @param {HTMLElement} container
 * @param {object} options
 * @param {object} options.map         from HtmlView.citationMap()
 * @param {string} options.paperTitle
 * @param {() => string} options.getMode
 * @param {(el: Element) => void} options.onJump        scroll the paper to a paragraph or heading
 * @param {{enter: Function, leave: Function, pin: Function}} options.cards   show a reference card for a row
 * @param {() => void} options.onClose
 */
export function renderCitationMap(container, { map, paperTitle, getMode, onJump, cards, onClose }) {
  const head = h("header", { class: "map-head" },
    h("div", {},
      h("div", { class: "map-title" }, "Citation map"),
      h("div", { class: "map-sub" }, map.sections.length
        ? `${map.totalPapers} papers cited in ${map.sections.length} ${map.sections.length === 1 ? "section" : "sections"}`
        : "No citations found"),
    ),
    h("button", { class: "icon-btn", title: "Close the citation map", "aria-label": "Close the citation map", onclick: onClose }, "×"),
  );

  if (!map.sections.length) {
    container.replaceChildren(head, h("p", { class: "map-empty" }, "This page has no linked citations to map."));
    return;
  }

  const citeRow = (cite) => {
    const row = h("button", { class: "map-cite" },
      h("span", { class: "map-cite-head" },
        cite.info.label && h("span", { class: "map-cite-tag" }, cite.info.label),
        h("span", { class: "map-cite-title" }, cite.info.titleGuess || truncate(cite.info.citation, 110)),
      ),
      cite.sentence && h("span", { class: "map-cite-why" }, cite.sentence),
    );
    const rectFn = () => row.getBoundingClientRect();
    row.addEventListener("mouseenter", () => cards.enter(row, rectFn, cite.info));
    row.addEventListener("mouseleave", () => cards.leave(row));
    row.addEventListener("click", () => cards.pin(row, rectFn, cite.info));
    return row;
  };

  const sectionEls = map.sections.map((section) => {
    const topicEls = section.topics.map((topic) => {
      const label = h("span", { class: "map-topic-label" }, truncate(topic.label, 130));
      const summary = h("p", { class: "map-topic-summary" }, topic.label.length > 130 ? topic.label : "");
      summary.hidden = !summary.textContent;
      const el = h("details", { class: "map-topic" },
        h("summary", {}, label, h("span", { class: "map-count" }, String(topic.cites.length))),
        h("div", { class: "map-topic-body" },
          summary,
          h("button", { class: "link-btn", onclick: () => onJump(topic.el) }, "Show this paragraph in the paper"),
          h("div", { class: "map-cites" }, topic.cites.map(citeRow)),
        ),
      );
      return { el, label, summary };
    });

    const note = h("div", { class: "card-note" });
    const el = h("details", { class: "map-section" },
      h("summary", {}, h("span", { class: "map-section-title" }, section.title), h("span", { class: "map-count" }, `${section.papers} ${section.papers === 1 ? "paper" : "papers"}`)),
      h("div", { class: "map-section-body" }, note, topicEls.map((t) => t.el)),
    );

    // Ask Claude for topic titles the first time a section is opened in Claude mode.
    let asked = false;
    el.addEventListener("toggle", async () => {
      if (!el.open || asked || getMode() !== "claude") return;
      asked = true;
      note.textContent = `${aiName()} is naming these topics…`;
      try {
        const { topics } = await getTopics({ paperTitle, section: section.title, paragraphs: section.topics.map((t) => t.text) });
        topics.forEach((topic, i) => {
          if (!topicEls[i] || !topic.title) return;
          topicEls[i].label.innerHTML = renderRich(topic.title);
          topicEls[i].summary.innerHTML = renderRich(topic.summary);
          topicEls[i].summary.hidden = !topic.summary;
        });
        note.textContent = `Topic titles and summaries by ${aiName()}.`;
      } catch (err) {
        asked = false;
        note.textContent = `Couldn't summarize these topics: ${truncate(err.message, 120)}`;
      }
    });
    return el;
  });

  container.replaceChildren(head, h("div", { class: "map-body" }, sectionEls));
}
