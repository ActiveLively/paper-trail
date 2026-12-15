# Paper Trail

A local reader for research papers. Paste a link; hover citations to see what they are; open them beside the paper you're reading and keep going.

## Run it

```bash
npm install
```

```bash
npm start
```

Then open http://localhost:4173. Needs Node 20 or newer.

For the no-AI extractive summaries, also run this once (needs Python 3):

```bash
npm run setup:extractive
```

It creates a `.venv` folder in the project and installs [sumy](https://github.com/miso-belica/sumy) into it.

## What it does

**Reading**

- **Search for a paper by title, author, or both** in the box at the top ("hinton dropout", "vaswani attention", or just a name). Matches appear as you type, with the matched author in bold; click one to open it. Pressing Enter searches more widely: it ranks by how well title and authors match, then by citations, and looks up the matched author's most cited papers. The search matches titles and author names, so a nickname that isn't in the title ("ResNet") may not find its paper.
- **Or open one directly** from an arXiv link or ID, a DOI, a PDF link, or a publisher / proceedings page. arXiv papers open as HTML; everything else opens as a PDF or a cleaned-up web page.
- **PDF pages or web text.** arXiv papers come in both editions, and a button in the pane's header switches between them: *PDF pages* shows the paper as separate sheets with a page counter, *Web text* as one continuous column. The choice is remembered and used for the next papers you open; a link that points at a PDF always opens as a PDF. The citation map and math-aware highlighting need the web edition.
- **Hover a citation** for a card with the paper's title, what it's commonly known as, authors, venue, and a short summary. Click the citation to pin the card.
- **Open beside** puts the cited paper in a new pane to the right. That pane works the same way, so you can follow references as deep as you like. Each pane's header shows where it came from.
- **Hover a figure, table, section or equation link** for a preview. *Show in split view* opens it in a second view of the same paper while your place stays put.
- **Split view** (a button in each pane's header) shows two independently scrolling views of one paper. The button next to it opens another copy side by side instead.
- **Zoom** each paper on its own with the − / + buttons in its header, a trackpad pinch, or Ctrl/Cmd + scroll. It magnifies like a page: line breaks stay where they are, and a zoomed-in page scrolls sideways. Click the percentage to return to 100%.

**Links that leave the app** (*Browser ↗*, the original paper, an author's homepage, a publisher's page) open in your system's default browser, not in a tab beside the app. Set `PAPERTRAIL_BROWSER` to use a different one.

**Highlighting**

- **A passage** (more than a few words): *Summarize*.
- **A word or term** (up to eight words): *Define*, or *Explain + related papers*, which explains the concept and lists papers about it that you can open beside the one you're reading.
- **An author's name**: *Author* shows where they are now, where they were before (marked school or company), what they work on, their paper and citation counts, and links to their Google Scholar, homepage, Twitter, LinkedIn and GitHub where those are on record. *Track author* adds them to your track list, and *Find their papers* searches for their work. This uses no AI and works with Summaries off.

Math in summaries, definitions and reference cards is typeset (with KaTeX) rather than shown as raw LaTeX.

**Citation map** (the list button in a pane's header)

A panel beside the paper with a drop-down per section. Each section lists its topics (the paragraphs that cite other work), and each topic lists the papers it cites along with the sentence that cites them. Hover or click a paper for its card; *Show this paragraph in the paper* jumps to it. With Summaries set to Claude, opening a section gives each topic a short title and a one-line summary. The map needs a paper's HTML edition; it is not available for PDFs.

**History** (top bar)

- *Recent searches*: papers you opened from the search box. The latest five also appear on the start screen.
- *Authors*: the people you track, each with their profile and buttons for their latest and most cited papers.
- *Summaries*: an index of the last 100 papers a summary was shown or made for, with each paper's card summary and any highlight summaries, definitions and explanations made while reading it. It can be filtered by title, nickname, author or text.

## Summaries: Claude, extractive, or off

The **Summaries** switch in the top bar has three settings. Your choice is remembered in the browser.

| Feature | **Claude** | **Extractive** (no AI) | **Off** |
|---|---|---|---|
| Reference cards | Nickname and a written summary | The paper's abstract, or Semantic Scholar's one-liner | Same as Extractive |
| Highlighted passage | *Summarize*: a written summary | *Key sentences*: the most central sentences, word for word | Nothing |
| Highlighted term: *Define* | Defined in the sense the passage uses | Wiktionary, else the opening of a Wikipedia article | Nothing |
| Highlighted term: *Explain + related papers* | Claude explains and names papers; each title is then checked against arXiv and Crossref | Wikipedia's opening, plus a literature search | Nothing |
| Citation map topics | A short title and summary per topic | Each topic's own first sentence | Same as Extractive |
| Uses Claude tokens | Yes | No | No |

**Extractive** uses no AI model. A small Python script (`python/extractive.py`) ranks the sentences of your selection with sumy's LexRank and returns the top few in their original order. It never rephrases or explains, so it is most useful on long selections such as a whole section. Dictionary and encyclopedia entries are general-purpose, so a term with a special meaning in the paper's field may get the everyday sense. Without AI a card only shows a nickname when the title announces one ("BERT: Pre-training of…").

**Claude** uses one of these, picked automatically:

1. `ANTHROPIC_API_KEY` set in the environment → the Claude API (`claude-opus-5-5` by default; override with `PAPERTRAIL_MODEL`).
2. Otherwise, a Claude Code install on this machine (on your `PATH`, or the copy inside the Claude desktop app), run with all tools disabled, using your existing sign-in. This counts against your Claude plan's usage.

A setting that isn't available on this machine is greyed out, and its tooltip says why. To make sure the server never calls Claude regardless of the switch, start it with `PAPERTRAIL_AI=off`.

## How much Claude it uses, and how fast it is

[usage.md](usage.md) has measured tokens, list-price cost and average time for every summary feature, with charts. Refresh it with:

```bash
npm run benchmark
```

That makes real Claude calls (about 18), so it uses tokens. The tooltip on the **Claude** setting also shows a running total of calls and tokens since the server started.

`npm test` checks that each feature's average time stays under a budget. By default it only runs the local no-AI summarizer; add `RUN_NETWORK_TESTS=1` for the web lookups and `RUN_CLAUDE_TESTS=1` for the Claude features (which uses tokens).

## Where the information comes from

- Search results, titles, authors and abstracts: arXiv, Crossref, and (when they aren't rate-limiting) Semantic Scholar and OpenAlex. Without a key OpenAlex allows roughly a hundred searches a day, so it is only asked when you press Enter. Only citation text, titles, search terms and paper IDs are sent to them.
- No-AI definitions and explanations: Wiktionary and Wikipedia. Only the highlighted term is sent.
- Author profiles: OpenAlex for affiliations, topics and counts. Profile links (Google Scholar, homepage, Twitter, LinkedIn, GitHub) come from the author's own ORCID record and from their Wikidata entry, and only when that entry carries the same ORCID, so a namesake's profiles are never shown. OpenAlex infers affiliations from papers, so they can lag or be wrong. When no Google Scholar, LinkedIn or homepage link is on record the card offers a search instead, drawn with a dashed border. Without a key OpenAlex allows roughly a hundred lookups a day.
- Nicknames, written summaries, definitions and topic titles: Claude, when **Summaries** is set to Claude. When no abstract could be found a card says its summary is from memory, which is worth double-checking.

## What is stored, and where

Everything stays on this computer, in folders that git ignores:

| Folder | Contents |
|---|---|
| `data/` | Your history: recent searches, the index of summaries, and your tracked authors |
| `.cache/` | Saved lookups and Claude answers, so repeats are instant and free |
| `.venv/` | The Python environment for extractive summaries |

Delete `data/` to erase the history, or use the *Clear* buttons in the History panel. The code contains no API keys; `ANTHROPIC_API_KEY` and the other keys below are only ever read from the environment, and `.env` files are git-ignored.

## Options

| Variable | Purpose |
|---|---|
| `PORT` | Port to listen on (default 4173) |
| `ANTHROPIC_API_KEY` | Use the Claude API |
| `PAPERTRAIL_MODEL` | Model for the Claude API |
| `CLAUDE_BIN` | Path to a specific `claude` binary |
| `PAPERTRAIL_AI` | Set to `off` so the server never calls Claude |
| `PAPERTRAIL_PYTHON` | Python to use for extractive summaries (default: the project's `.venv`, then `python3`) |
| `PAPERTRAIL_BROWSER` | Application to open outgoing links in, e.g. `Firefox` (default: the system's default browser) |
| `S2_API_KEY` | Semantic Scholar key, for more reliable lookups and TL;DRs |
| `OPENALEX_API_KEY` | OpenAlex key |

## Known limits

- Some publisher sites (MIT Press, ACM and others) only admit people in a browser, or need a sign-in, and also forbid being embedded in another page. The app doesn't try to get past that. It first looks for the paper's arXiv version or an open-access copy and shows that with a note saying so; if there is none, it opens the publisher's page in your default browser.
- In PDFs, citation cards rely on the link annotations LaTeX adds. Scanned PDFs and PDFs without internal links get no hover cards, and PDFs have no citation map.
- Web pages are shown without their scripts, so pages that build themselves in the browser may come up empty.
- Wikipedia and Wiktionary allow only a few anonymous requests in a row. After a burst of no-AI lookups the app says so and works again about half a minute later.
