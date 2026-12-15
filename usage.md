# Usage and speed of the summary features

Measured on 2026-12-15 with `npm run benchmark`: 3 runs of each feature, on text from *Attention Is All You Need*.
Claude backend during the run: Claude (this machine's sign-in).

Re-run the command to refresh this file; times vary with the network and with load on Claude.

## Features that use Claude

| # | Feature | Model | Avg time | Fastest – slowest | Tokens in | Tokens out | List-price cost per call |
|---|---|---|---|---|---|---|---|
| 1 | Reference card: nickname + summary | claude-haiku-5-5 | 2.9 s | 2.5 s – 3.3 s | 1,388 | 202 | $0.0004 |
| 2 | Define a highlighted term | claude-haiku-5-5 | 2.3 s | 1.6 s – 2.9 s | 1,388 | 193 | $0.0004 |
| 3 | Explain a concept + suggest papers | claude-sonnet-5-5 | 6.4 s | 5.0 s – 7.5 s | 1,510 | 879 | $0.015 |
| 4 | Citation map: topics for one section (4 paragraphs) | claude-haiku-5-5 | 3.4 s | 3.3 s – 3.6 s | 1,489 | 480 | $0.0003 |
| 5 | Summarize a highlight (195 words) | claude-sonnet-5-5 | 3.8 s | 3.5 s – 4.2 s | 1,195 | 366 | $0.0053 |
| 6 | Summarize a highlight (943 words) | claude-sonnet-5-5 | 4.8 s | 4.4 s – 5.2 s | 2,855 | 578 | $0.0098 |

- **Tokens in** counts everything Claude read for the call: the instructions, the text you selected, and (through Claude Code) about 600 tokens of fixed overhead.
- **List-price cost** is what the call would cost at Claude API prices, as reported by Claude. Through a Claude subscription nothing is billed per call; the tokens count against your plan's usage limits instead.
- Reference cards and definitions are saved after the first time, so hovering the same citation again uses no tokens. Highlight summaries are not saved.

```mermaid
xychart-beta horizontal
    title "Claude tokens per call (input + output)"
    x-axis ["1. Reference card", "2. Define a highlighted term", "3. Explain a concept + suggest papers", "4. Citation map", "5. Summarize a highlight", "6. Summarize a highlight"]
    y-axis "tokens" 0 --> 3776.3
    bar [1590, 1581, 2389, 1969, 1561, 3433]
```

## Features that use no AI

| # | Feature | Runs on | Avg time | Fastest – slowest | Claude tokens |
|---|---|---|---|---|---|
| 7 | Key sentences, LexRank (943 words) | this computer (Python) | 0.18 s | 0.17 s – 0.20 s | 0 |
| 8 | Key sentences, LexRank (whole paper, 3,531 words) | this computer (Python) | 0.18 s | 0.18 s – 0.18 s | 0 |
| 9 | Reference lookup (arXiv, Crossref, Semantic Scholar) | public web services | 0.70 s | 0.47 s – 1.0 s | 0 |
| 10 | Define a term (Wiktionary / Wikipedia) | public web services | 0.53 s | 0.08 s – 0.88 s | 0 |
| 11 | Explain a concept + related papers (Wikipedia + literature search) | public web services | 0.50 s | 0.33 s – 0.63 s | 0 |

## Time per call, all features

```mermaid
xychart-beta horizontal
    title "Average time per call (seconds)"
    x-axis ["1. Reference card", "2. Define a highlighted term", "3. Explain a concept + suggest papers", "4. Citation map", "5. Summarize a highlight", "6. Summarize a highlight", "7. Key sentences, LexRank", "8. Key sentences, LexRank", "9. Reference lookup", "10. Define a term", "11. Explain a concept + related papers"]
    y-axis "seconds" 0 --> 7.1
    bar [2.9, 2.3, 6.38, 3.41, 3.79, 4.84, 0.18, 0.18, 0.7, 0.53, 0.5]
```
