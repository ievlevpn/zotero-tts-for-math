# TTS for Math

A Zotero plugin that makes **Read Aloud** and **[OpenReader](https://github.com/xujialiu/zotero-tts)** read mathematical papers and PDF tables like a human speaking in a seminar — instead of stumbling over garbled PDF glyphs and walls of table numbers.

- Handles **display equations**, **inline math**, and **PDF tables**.
- Works with **Zotero's built-in Read Aloud** and **OpenReader** (`zotero-tts`) without modifying your PDF files on disk.
- Supports **keyless local CLIs** (Codex CLI, Claude Code CLI, Antigravity CLI `agy`, Gemini CLI, Ollama) and **API keys** (OpenAI, Anthropic, Gemini, OpenRouter, custom) — can **discover & import** backends from **[LLM for Zotero](https://github.com/xujialiu/llm-for-zotero)** while keeping its own independent model settings (so you can use a faster, cheaper model for formulas).
- Designed to stay **fast and token-efficient**: simple inline math is spoken locally at 0 tokens, and everything else is cropped into tightly packed `1024×1024` batches and cached per PDF.

---

## Install

1. Download `tts-for-math.xpi` from the latest [GitHub Release](https://github.com/ievlevpn/zotero-tts-for-math/releases/latest).
2. In Zotero: **Tools → Plugins → ⚙ → Install Plugin From File…** and pick `tts-for-math.xpi`.
3. Open **Zotero → Settings → TTS for Math** to choose your AI backend (or leave it synced to **LLM for Zotero**), then click **Test connection**.

Requires **Zotero 7 or later** (tested on Zotero 7, 8, and 11 beta). Existing installs update automatically from GitHub Releases.

---

## Quick Start

Once installed, open any PDF and start listening — you have two ways to use it:

### 1. Just press Read Aloud (automatic, page-by-page)
With **Auto-enhance uncached pages during Read Aloud** enabled (on by default), simply start Read Aloud (Zotero native or OpenReader):
- The plugin enhances the current page before playback begins, then quietly prefetches upcoming pages ahead of you as you listen.
- Everything generated is cached on disk immediately, so re-listening costs **0 tokens**.

### 2. Pre-enhance from the toolbar (`Σ🔊`)
Click the **Σ🔊** button in the PDF reader toolbar to open the quick popover:
- **Enhance Page N** — process only the current page.
- **Pages N–M** — process the next 5 pages.
- **Whole PDF** — batch-process and cache the entire paper in one go (safe to **Cancel** mid-run — every completed batch is kept in cache).
- **Switch Model & Style right in the viewer** — pick a faster/cheaper model (e.g. `gpt-5.4-mini`, `haiku`, `gemini-4-hydrogen-low`, `gemini-2.5-flash`), switch between discovered backends, or enter a custom model ID without leaving the PDF or changing **LLM for Zotero**.
- **Shared cache across models + targeted regeneration** — cached descriptions are keyed by `(PDF, style)`, so switching models reuses everything already generated at 0 tokens. If you're unsatisfied with a cheaper model's result, switch to a stronger model and click **`↻`** on any individual formula/table card (or **`Regenerate ▾`** for a page, 5 pages, or the whole PDF).
- **Click any item** in the current-page preview list to edit its spoken wording and save your override straight into the cache.

Prose keeps Zotero's word-by-word highlighting during Read Aloud, while enhanced formulas and tables highlight their exact bounding boxes on the page. When Read Aloud stops, the original document text is restored cleanly.

---

## Supported AI Backends

Configure in **Zotero → Settings → TTS for Math**:

- **Independent settings + LLM for Zotero discovery** — TTS for Math keeps its own independent provider & model settings so you can use a fast, inexpensive model here while keeping flagship models in `llm-for-zotero`. Any backends configured in `llm-for-zotero` are discovered automatically for one-click import in Settings or the viewer popover, without ever modifying `llm-for-zotero`.
- **No API key required (uses your local CLI login or local server):**
  - **Codex CLI** (`codex exec`)
  - **Claude Code CLI** (`claude -p`)
  - **Antigravity CLI** (`agy -p`)
  - **Gemini CLI** (`gemini -p`)
  - **Ollama** (local vision models such as `qwen2.5vl`)
- **Bring your own API key:**
  - **OpenAI** (Responses API or Chat Completions)
  - **Anthropic** (Messages API, with system-prompt caching)
  - **Google Gemini** (native `generateContent`)
  - **OpenRouter** or any **Custom OpenAI-compatible** endpoint

---

## Speech Styles

Switch styles anytime from the toolbar popover or Settings. Each style keeps its own cache bucket, so switching styles never overwrites earlier work.

| Style | Best for |
|---|---|
| **Natural Spoken Math** *(default)* | Seminar-style reading: natural pacing pauses at equation seams, context-aware disambiguation (`vector x`, `capital Gamma` only when colliding), ear-tested TTS phonetics (`ksee`, `fie`, `sigh`, `Lee algebra`), and clean table narration. |
| **Literal / Exact** | Careful listening with every index, bound, grouping, and table row/column header read explicitly. |
| **Intuitive / Conceptual** | Natural speech for inline math; concise 1–3 sentence conceptual summaries for heavy display equations and tables. |
| **Brief / Skim** | Ultra-short descriptions (≤ 12 words for equations, one sentence for tables) for fast skimming. |
| **Custom** | Write your own full prompt. |

Use **Extra instructions** to layer preferences onto any preset — for example, *"Speak in Russian"* or *"Read ||x|| as norm of x"*. (Non-English instructions automatically bypass the English local lexicon.)

---

## Reading PDF Tables

Zotero's layout analyzer detects PDF tables automatically. With **Enhance tables** enabled (on by default):
- Each table is cropped together with its nearby caption and trailing footnote (e.g. `* p < 0.05`, `Bold denotes best`) so the AI knows units and conventions.
- Instead of reading a garbled stream of disconnected headers and numbers, Read Aloud pairs values with their row and column headers — or summarizes standout results and trends for large tables — without repeating the caption Read Aloud already spoke.
- **OpenReader users:** make sure OpenReader's *"Skip PDF tables"* option is turned **off** if you want enhanced tables read aloud.

---

## Quality & Token Efficiency

Sending full PDF pages to a vision model is slow and expensive, while feeding raw PDF text loses fractions, hats/bars, script fonts, and table columns. TTS for Math combines three tiers:

1. **0-token local math lexicon** — unambiguous inline math (`x_n`, `x_n → x`, `L^2(Ω)`, `ℝ^n`, `SU(2)`, `ℓ^2`, `p < 0.05`, `78.2 ± 0.4`, `10^{-3}`, `O(n log n)`) is spoken deterministically before any PDF page is rendered, keeping pronunciation consistent across the entire paper. Display equations, bold vectors/matrices, accents/diacritics, integrals, norms, and tables always go to the Vision LLM.
2. **0-token cross-page visual deduplication** — recurring inline notation (`‖u‖_{L^2(Ω)}`, `\hat{\theta}_n`) is matched across pages via a jitter-tolerant perceptual crop hash and translated only once per paper.
3. **Tightly packed `1024×1024` contact sheets** — only the remaining formula/table regions are cropped, whitespace-trimmed, and 2D shelf-packed into `1024×1024` tile-aligned contact sheets (`28` items/sheet; up to 3 sheets per CLI call) with a compact per-document `Notation:` glossary to prevent pronunciation drift across batches.
4. **Post-LLM leak repair & missing-ID retry** — automatically cleans slipped symbols/LaTeX commands (`\alpha`, `≤`, `=`, `$`, `Lie` → `Lee`), flags dropped negations/quantifiers, and retries any omitted batch IDs.
5. **Transparent token counter** — displays exact provider-reported tokens (separating new vs. cached input, output, reasoning, and per-formula cost) in both the popover and Settings. Estimates are explicitly labeled `(est.)` only if a provider omits `usage`.
6. **Non-destructive persistent cache** — stored in `<Zotero Data Directory>/tts-for-math-cache/` per `(PDF hash, style hash)`. Your PDFs are never modified.

---

## Development

Zero build tools or npm dependencies — plain bootstrapped Zotero plugin JS, directly testable in Node:

```sh
node lint.js    # syntax, manifest, prefs ID, and XUL menulist checks
node test.js    # unit tests (SDT detection, textMap slicing, lexicon, batching, providers, cache, tables)
./build.sh      # lint + test + build tts-for-math.xpi
```

To test live changes without reinstalling the `.xpi` every time, create a plain text file named `tts-for-math@local` inside `<Zotero Profile>/extensions/` containing the absolute path to this repository, then restart Zotero.

To publish a new version: bump `"version"` in [manifest.json](manifest.json) and run `./release.sh` (builds `tts-for-math.xpi`, regenerates `update.json`, commits, pushes to `master`, and publishes a GitHub Release with the `.xpi` attached).

---

## Acknowledgments

- Phonetic English math TTS rules, whole-expression dictionary, and leak-check patterns inspired by [ilnur-baibulov/lecture-board](https://github.com/ilnur-baibulov/lecture-board).
- Designed for seamless compatibility with [OpenReader](https://github.com/xujialiu/zotero-tts) and [LLM for Zotero](https://github.com/xujialiu/llm-for-zotero).

## License

[MIT](LICENSE) © Pavel Ievlev
