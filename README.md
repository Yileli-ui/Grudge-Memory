# Grudge Memory (记恶)

A long-term memory extension for [SillyTavern](https://github.com/SillyTavern/SillyTavern), built for long Chinese-language roleplay.

> **This is a modified fork of [Anima Memory System](https://github.com/Ellinav/Anima-Memory-System) by Ellina.**
> It is not affiliated with or endorsed by the original author. See [Credits and license](#credits-and-license).

The user interface, default prompts and code comments are in Chinese.

## What it does

Grudge Memory keeps several layers of memory for a chat and feeds the relevant parts back to the main model on each turn.

| Layer | How it works |
|---|---|
| State variables | A per-message state snapshot (`grudge_data`). After each AI reply, a secondary model writes line-based change operations; a rule engine applies them, with schema checks, locked fields, and undo/redo. Optional modules: faction book, location book, recent goals, one-line round summary. |
| In-message state panel | A panel under each AI message to view and edit the state in place (inline edit, lock, undo, carry a correction forward to later messages). |
| Summary slices | Every N messages the chat is summarized into slices, snapped to scene breaks, stored in the chat lorebook and vectorized. |
| Volumes and portraits | Slices are rolled up into volume summaries, then into per-character portraits. Older volumes stay searchable. |
| Hybrid retrieval | BM25 (jieba + custom dictionary) plus dense embeddings, fused with RRF, optional rerank, decayed by narrative distance. |
| Active recall | The main model can emit `<recall>` to look something up and continue with the result. |
| Relay between recent and old context | Recent messages are sent as text, older ones as summary slices, split at the hide boundary so nothing is sent twice. |

Also included: knowledge bases, a memory graph, branch adoption (a new chat branch inherits the parent's memory and trims the future part), a global on/off switch, a retrieval test page, and an incident log for troubleshooting.

The control panel opens from SillyTavern's extensions menu → 记恶. It has eight pages in three groups: daily use (overview, state tracking, summaries), memory store (retrieval, knowledge bases, memory graph), and settings (model APIs, tools and diagnostics).

## Requirements

- SillyTavern 1.12.0 or newer, with server plugins enabled (`enableServerPlugins: true` in `config.yaml`).
- The backend server plugin [grudge-rag](https://github.com/Yileli-ui/grudge-rag). Summaries, retrieval and knowledge bases need it.
- An OpenAI-compatible API for the secondary model (state updates and summaries).
- For dense retrieval: an embedding API (for example Qwen3-Embedding). Rerank is optional. Without an embedding API, retrieval falls back to BM25 only.

## Installation

1. **Frontend extension.** In SillyTavern: Extensions → Install extension → paste
   `https://github.com/Yileli-ui/Grudge-Memory`.
   Keep the folder name `Grudge-Memory`.
2. **Backend plugin.**
   ```sh
   cd SillyTavern/plugins
   git clone https://github.com/Yileli-ui/grudge-rag
   cd grudge-rag
   npm install
   ```
   `npm install` also applies a small patch to `vectra` through `patch-package`.
3. Set `enableServerPlugins: true` in SillyTavern's `config.yaml`, restart SillyTavern, then hard-refresh the browser page.
4. Open the 记恶 panel and fill in your API settings on the model API page.

## Coming from Anima Memory System

Grudge Memory renamed all of its data keys (`anima_*` → `grudge_*`, the backend id `anima-rag` → `grudge-rag`), so it cannot read Anima data directly. Do not run both extensions at the same time.

To migrate existing chats, lorebooks, character cards, presets and settings, use the script in `tools/migrate-from-anima/` **with SillyTavern closed**:

```sh
# dry run: prints a report, writes nothing
node tools/migrate-from-anima/migrate.mjs --data <SillyTavern>/data/default-user --check-port 8000

# apply: backs up every file it changes before writing
node tools/migrate-from-anima/migrate.mjs --data <SillyTavern>/data/default-user --check-port 8000 --apply

# roll back one applied run
node tools/migrate-from-anima/restore.mjs --from <backup folder printed by migrate.mjs>
```

`verify.mjs` checks that a migration changed nothing except the renamed keys. For the backend, copy the `data/` and `vectors/` folders from `plugins/anima-rag/` into `plugins/grudge-rag/`.

## Data key reference

These identifiers hold existing data. Changing them in a refactor disconnects old chats from their memory.

- Settings key `grudge_memory_system` (extension settings)
- Backend plugin id `grudge-rag` (routes `/api/plugins/grudge-rag/*` and the `vectors/` folder)
- Lorebook `extra.createdBy`: `grudge_summary` / `grudge_volume`; entry names `GRUDGE_*` / `chapter_*`
- Chat metadata keys `grudge_*`
- Interceptor global `Grudge_RAG_Interceptor` (referenced in `manifest.json`)
- Message variable `grudge_data`; vector ids `{batch}_{slice}` / `vol_{n}`

## Development

```sh
npm install   # dev dependencies for the tests only (lodash, zod)
npm test      # frontend tests + migration script tests
```

The test harness expects the folder to be named `Grudge-Memory`. SillyTavern itself does not need `npm install` in this folder.

## Credits and license

Grudge Memory is a derivative of **Anima Memory System** by **Ellina** ([Ellinav](https://github.com/Ellinav)):
<https://github.com/Ellinav/Anima-Memory-System>, forked at version 3.2.6 and last synced with 3.3.6 (commit `d92dfc4`).
It has been substantially modified since; see [NOTICE](NOTICE) for what changed.

The original work is licensed under [Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)](https://creativecommons.org/licenses/by-nc/4.0/).
This fork is released under the same license; the full text is in [LICENSE.txt](LICENSE.txt).
**Non-commercial use only.** Provided as is, without warranty of any kind.

Bundled third-party code keeps its own license: js-yaml (MIT), Zod (MIT), DOMPurify (Apache-2.0 / MPL-2.0, test harness only), and TypeScript declarations from [JS-Slash-Runner](https://github.com/N0VI028/JS-Slash-Runner) under `types/`.
