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

- **A passage** (more than a few words): *Summarize*, *Explain* or *Ask*. **An equation**: *Explain* or *Ask*.
- **A word or term** (up to eight words): *Define*, or *Explain + related papers*, which explains the concept and lists papers about it that you can open beside the one you're reading.
- **An author's name**: *Author* shows where they are now, where they were before (marked school or company), what they work on, their paper and citation counts, and links to their Google Scholar, homepage, Twitter, LinkedIn and GitHub where those are on record. *Track author* adds them to your track list, and *Find their papers* searches for their work. This uses no AI and works with Summaries off.

  The places are worked out from the affiliations printed on the author's own papers, and the card says how sure it is:
  - *On this paper* is the affiliation recorded for them on the paper you are reading.
  - *Now at* becomes *Last seen at* when their newest papers are more than two years old, since someone who has stopped publishing may have moved.
  - *Possibly now* is a place named on a single newer paper: a move, or a mistake in the record.
  - *Before* lists only places that were their main affiliation for a while. A place named on one or two papers among many is left out, because it is usually a co-author's.
  - When the database has filed several people with the same name as one author, only the papers connected to this paper's co-authors are used, and the card says so. Their newest work can be missing in that case.
  - A name that isn't on the paper's author list (one from the references, say) can only be matched by name. The card then lists the other people with that name, and clicking one shows them instead.

Math in summaries, definitions and reference cards is typeset (with KaTeX) rather than shown as raw LaTeX.

**Highlight actions in full.** Each button shows its shortcut key, which works while text is highlighted:

| Key | Button | What it does |
|---|---|---|
| `S` | Summarize | Shortens a passage: its main point in a few lines. If the passage states the paper's contributions (introductions usually do), the summary ends with every one of them, with names and numbers kept. |
| `E` | Explain | Unpacks a passage or an equation instead of shortening it: what each symbol stands for, what each term does, the steps the authors skip. Usually longer than what you highlighted. On a short term, `E` is *Explain + related papers* instead. |
| `D` | Define | A short term, defined as the paper uses it. |
| `C` | Ask | A chat about the highlighted text. The passage stays as context for every question. *Continue in Claude ↗* opens the same passage and question on the AI's own site. |
| `A` | Author | Who a highlighted name is. |
| `H` | Highlight | Marks the text in a pen colour, like a highlighter. Uses no AI and works with Summaries off. |

**Highlighter.** Select any text in a paper and press `H`, or click a colour dot (yellow, green, blue, pink) next to the *Highlight* button; `H` reuses the last colour. The mark stays on the paper, comes back when you reopen it, and is listed in the notes sidebar under that paper. Click a highlight in the paper for a small menu: change its colour, add a comment (kept with the highlight in the sidebar), or remove it. A highlight belongs to the view it was made in: one made in *PDF pages* shows in PDF pages, one made in *Web text* shows in web text.

**What an equation's variables mean.** *Explain* and *Ask* send the AI more than the highlight: about 1,600 characters of the text before it and 1,200 after it (the "where ..." that follows an equation usually defines its symbols). In the web-text view they also send up to eight sentences from elsewhere in the paper that mention the same symbols, preferring the one where a symbol is given a value or a definition (`d_model = 512`, "where ε_θ is ..."). The explanation of an equation starts with a list of every symbol and what it stands for in this paper; a symbol that none of that text defines gets its usual meaning, marked "(not defined in the text shown)". In the PDF view only the neighbouring text is sent, because a PDF's formulas carry no markup to match symbols by.

**Equations shown as equations.** Text selected in a PDF keeps an equation's characters but not its layout (`Attention(Q, K, V ) = softmax( QKT √dk )V`). When you explain such an equation, the AI first rewrites it in LaTeX from the selected text and its surroundings, and the card shows that typeset where it would otherwise quote the raw selection; hover it to see the text as highlighted. The same goes for the note if you send it to the sidebar. In the web-text view the selection already carries LaTeX, so it is typeset as it is.

Results open in a floating card. **Send to sidebar** on the card moves the result to the notes sidebar; it works while the result is still loading, and the request carries on there.

**Notes sidebar** (top bar: *Notes*)

- Kept results are grouped by paper. Highlight anything inside a note to define, explain, summarize or ask about it; the follow-up is filed under the note it came from, to any depth.
- The sidebar shows the notes of the paper you are reading. Papers opened from one another (with *Open beside*) share their notes; a paper opened on its own has its own. Tick **All papers** to see everything, with a **Resume** button that reopens a paper in the view its notes were made in.
- Each note made from a passage has a colour, and the passage is tinted with it in the paper. Click a note to jump to its passage. Several notes on one passage tint it once.
- Opening a paper that has notes from an earlier visit says so and offers to show them.
- **Open new results here** sends every new result straight to the sidebar instead of a card.

**Your own PDFs**: drop a PDF anywhere in the window, or use the **+** at the end of the search box. The file is copied into `data/uploads/` so it can be reopened from history, projects and notes.

**Citation map** (the list button in a pane's header)

A panel beside the paper with a drop-down per section. Each section lists its topics (the paragraphs that cite other work), and each topic lists the papers it cites along with the sentence that cites them. Hover or click a paper for its card; *Show this paragraph in the paper* jumps to it. With Summaries set to Claude, opening a section gives each topic a short title and a one-line summary. The map needs a paper's HTML edition; it is not available for PDFs.

**Projects** (top bar)

Folders for papers that belong together. Add the paper you're reading with the folder button in its header, or any cited paper with *Project* on its reference card; a paper can be in several projects. The Projects panel lists each project's papers to open (one at a time, or *Open all* for up to six side by side), and lets you rename or delete a project. Projects also appear on the start screen.

**Paper map** (top bar: *Map*)

A web of the papers in your bank (the summaries index, recent searches, projects, and everything you've opened) showing how they relate:

- An arrow from A to B means A cites B. The app learns this by reading the reference list of each paper you open, and from the citations you hover.
- A dashed line means two papers share an author.
- Papers are coloured by project; a dark ring marks papers you've opened.

Drag to pan, scroll or pinch to zoom, drag a paper to move it. Click a paper for its summary, what it cites and what cites it, with buttons to open it or file it in a project. You can filter to one project and hide shared-author links or unconnected papers. Links only exist between papers already in your bank, and reference lists can only be read from a paper's web edition, so a paper that exists only as a PDF gains links through hovered citations alone.

**Settings** (the gear in the top bar)

How many papers the summaries index keeps: 250 by default, anything from 10 to 5,000. Lowering it removes the papers you saw longest ago.

**History** (top bar)

- *Recent searches*: papers you opened from the search box. The latest five also appear on the start screen.
- *Authors*: the people you track, each with their profile and buttons for their latest and most cited papers.
- *Summaries*: an index of the last 250 papers (changeable in Settings) a summary was shown or made for, with each paper's card summary and any highlight summaries, definitions and explanations made while reading it. It can be filtered by title, nickname, author or text.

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

**OpenAI instead of Claude (untested).** The same features can run on OpenAI models, through one of:

1. `OPENAI_API_KEY` set in the environment → the Chat Completions API (`gpt-5` by default; override with `PAPERTRAIL_OPENAI_MODEL`, and `OPENAI_BASE_URL` for a compatible server).
2. Otherwise, a Codex CLI on your `PATH`, run as `codex exec` in a read-only sandbox in an empty folder, using your ChatGPT sign-in. Replies arrive all at once, not streamed, and token counts aren't reported.

Claude is used when both are available. Choose in **Settings → AI for summaries and chat**, or start the server with `PAPERTRAIL_PROVIDER=openai`. The first choice of the Summaries switch is then labelled *ChatGPT*. This path was written from OpenAI's public API description and has never been run: there was no key or Codex install on the machine it was written on. Saved card summaries are reused whichever AI wrote them.

A setting that isn't available on this machine is greyed out, and its tooltip says why. To make sure the server never calls an AI regardless of the switch, start it with `PAPERTRAIL_AI=off`.

## How much Claude it uses, and how fast it is

[usage.md](usage.md) has measured tokens, list-price cost and average time for every summary feature, with charts. Refresh it with:

```bash
npm run benchmark
```

That makes real Claude calls (about 18), so it uses tokens. The tooltip on the **Claude** setting also shows a running total of calls and tokens since the server started.

`npm test` checks that each feature's average time stays under a budget, and that author profiles are worked out correctly from made-up lists of papers. By default it only runs the local no-AI summarizer; add `RUN_NETWORK_TESTS=1` for the web lookups and `RUN_CLAUDE_TESTS=1` for the Claude features (which uses tokens).

## Where the information comes from

- Search results, titles, authors and abstracts: arXiv, Crossref, and (when they aren't rate-limiting) Semantic Scholar and OpenAlex. Without a key OpenAlex allows roughly a hundred searches a day, so it is only asked when you press Enter. Only citation text, titles, search terms and paper IDs are sent to them.
- No-AI definitions and explanations: Wiktionary and Wikipedia. Only the highlighted term is sent.
- Author profiles: OpenAlex for the author's papers, topics and counts. Profile links (Google Scholar, homepage, Twitter, LinkedIn, GitHub) come from the author's own ORCID record and from their Wikidata entry, and only when that entry carries the same ORCID, so a namesake's profiles are never shown. OpenAlex builds its author records by machine: a co-author's institution is sometimes attached to the wrong person, and people who share a name are sometimes merged. Paper Trail filters for both (see *An author's name* above) but cannot catch every case, and a profile is only as current as the author's latest paper. When no Google Scholar, LinkedIn or homepage link is on record the card offers a search instead, drawn with a dashed border. Each profile takes a handful of requests; without a key, OpenAlex's free daily allowance is shared by everyone on your network, and setting `OPENALEX_API_KEY` gives you your own.
- Nicknames, written summaries, definitions and topic titles: Claude, when **Summaries** is set to Claude. When no abstract could be found a card says its summary is from memory, which is worth double-checking.

## What is stored, and where

Everything stays on this computer, in folders that git ignores:

| Folder | Contents |
|---|---|
| `data/` | Your history: recent searches, the index of summaries, tracked authors, projects, notes and chats, the reference lists behind the paper map, and settings. `data/uploads/` holds the PDFs you dropped in |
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
| `PAPERTRAIL_AI` | Set to `off` so the server never calls an AI |
| `PAPERTRAIL_PROVIDER` | `claude` or `openai`: which AI to prefer when both are available (Settings overrides it) |
| `OPENAI_API_KEY` | Use the OpenAI API (untested) |
| `PAPERTRAIL_OPENAI_MODEL` | Model for the OpenAI API (default `gpt-5`) |
| `OPENAI_BASE_URL` | A server that speaks the Chat Completions format, in place of api.openai.com |
| `CODEX_BIN`, `PAPERTRAIL_CODEX_MODEL` | Path to a specific `codex` binary; model for it |
| `PAPERTRAIL_PYTHON` | Python to use for extractive summaries (default: the project's `.venv`, then `python3`) |
| `PAPERTRAIL_BROWSER` | Application to open outgoing links in, e.g. `Firefox` (default: the system's default browser) |
| `S2_API_KEY` | Semantic Scholar key, for more reliable lookups and TL;DRs |
| `OPENALEX_API_KEY` | OpenAlex key |

## Known limits

- Some publisher sites (MIT Press, ACM and others) only admit people in a browser, or need a sign-in, and also forbid being embedded in another page. The app doesn't try to get past that. It first looks for the paper's arXiv version or an open-access copy and shows that with a note saying so; if there is none, it opens the publisher's page in your default browser.
- In PDFs, citation cards rely on the link annotations LaTeX adds. Scanned PDFs and PDFs without internal links get no hover cards, and PDFs have no citation map.
- Web pages are shown without their scripts, so pages that build themselves in the browser may come up empty.
- Wikipedia and Wiktionary allow only a few anonymous requests in a row. After a burst of no-AI lookups the app says so and works again about half a minute later.
