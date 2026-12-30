<div align="center">

# commonplot core

**The ingestion engine behind [commonplot.co](https://www.commonplot.co)**

[![License: PolyForm Noncommercial](https://img.shields.io/badge/License-PolyForm%20Noncommercial-orange.svg)](LICENSE.md)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Website](https://img.shields.io/badge/commonplot.co-live-00c853)](https://www.commonplot.co)

[English](README.md) | [繁體中文](README.zh-TW.md)

</div>

A Cloudflare Worker that turns links, feeds and uploads into readable
Resources. It reads the source, works out what it is (a paper's DOI, a video's
channel, a post's author), stores the text in Postgres as a document tree, and
then makes what is built on it: entities, translations and a search index.

This repository also holds the [commonplot plugin](plugins/commonplot) for
Claude.

## Sources

| Input | How it is read |
| --- | --- |
| Web page | Fetched, and its article extracted with Defuddle; a headless browser opens a page that answers 403 or comes back empty |
| PDF, linked or uploaded | Mistral OCR reads the text, tables, formulas and references; a small container (pdf.js) draws the figures and the cover |
| Paper | Found by its DOI, arXiv or OpenAlex id, or by what a PDF or page prints; described by OpenAlex, or doi.org when OpenAlex lacks it; read from its PDF: the one given, arXiv's, or OpenAlex's |
| Uploaded image | A model says what it shows and transcribes the text in it |
| X | A post or an Article, with its media and the post it quotes, from FxTwitter |
| YouTube | Details from the Data API, chapters from the description, and captions |
| LessWrong | The post's Markdown, from GraphQL |
| Discourse | A topic's first post, without the replies |

Monitors bring in new entries on their own from RSS, Atom and JSON feeds,
YouTube channels and X accounts.

## How it works

```mermaid
flowchart TD
  monitors["Monitors<br/>checked by cron"] --> admit
  web["App<br/>a link or an upload"] --> admit
  resync["Resync<br/>an existing Resource"] --> admit

  admit["admitRequests<br/>one run per target"] --> acquire

  subgraph run["ResourceProcessingV2Workflow"]
    acquire["Read the source"] --> judge["Judge it, host its pictures"]
    judge --> write["Write the Resource<br/>and the work still to do"]
  end

  judge -. "a monitor's entry<br/>of low quality" .-> rejected["Rejected"]
  write --> pg[("Postgres")]
  write --> entities["Entities"]
  write --> translations["Translations"]
  write --> queue["Search index<br/>Queue → Vectorize and Postgres"]
  write --> file["App files it for<br/>whoever imported it"]
```

1. **Admit.** Every request goes through `admitRequests`. Requests for the same
   thing share one run. A run's steps retry; a run that still fails is final.
2. **Read.** The first extractor in `src/acquire/index.ts` that knows the
   address reads it. Any other address is a web page.
3. **Judge.** One call to Jev, a classifier, answers every closed question: what
   kind of page it is, which blocks the site added around the article, and, for a
   monitor's entry, whether it is worth keeping. The language is told from the
   text itself, without a call.
4. **Write.** One transaction stores the text, its identifiers and links, and a
   row for each entity or translation run it needs, so nothing is forgotten if
   the run dies. A link someone saved is written before step 3, with its pictures
   where their page keeps them, so they read it at once; it is written again when
   it is judged and its pictures are hosted. A short page is judged first, as it
   may be a bot check.
5. **Follow up.** Entities, translations, the search index and filing run apart:
   one failing leaves the Resource and the others as they are.

What a post or a linkpost shares is linked to it when it is already a Resource;
it is not brought in for it.

**Every five minutes** a cron checks the monitors that are due, starts entity
and translation runs that failed or died (five attempts at most), settles
requests whose run went quiet, and merges entities that turn out to be the same.

**On request**, the app calls one of four methods over service RPC
(`src/index.ts`). Core knows nothing of accounts, plans or billing; the app
decides who may ask.

| Method | What it does |
| --- | --- |
| `acquire` | Reads a link, or a Resource again. The app may give its own request id and follow the request by it. |
| `derive` | Translates a Resource, or finds its entities again. |
| `remove` | Deletes a Resource with its images and vectors. |
| `search` | Finds the Resources nearest some words, or nearest other Resources. |

Translations are into Traditional Chinese, English and Japanese. Only what a
monitor found is translated without anyone asking, into Traditional Chinese.

## Models

| Work | Model | Through |
| --- | --- | --- |
| Translation, image reading | DeepSeek Flash | OpenRouter, on AI Gateway |
| Closed questions | Jev | AI Gateway |
| Search vectors | bge-m3 | Workers AI |
| Finding names | GLiNER 2.5 | Fastino |
| PDFs | Mistral OCR | Mistral |

Each is named in the code that calls it. Thresholds were measured on one
version, so measure again when changing Jev's questions or model;
`scripts/quality-eval.mjs` does it for the quality question.

## Layout

```
src/
├── index.ts     what the app can call, the cron and the Queue
├── contracts/   schemas and pure rules the app's code imports too: kinds, URLs, Markdown, languages
├── acquire/     a file per source; paper/ finds and describes works, pdf/ reads and draws PDFs
├── judge/       what Jev is asked about a document
├── ingest/      requests, and the Workflow that turns one into a Resource
├── derive/      entities and translations
├── monitors/    feeds, YouTube channels and X accounts
├── search/      vectors and words, the Queue consumer, retrieval and backfill
├── store/       the database connection, and writing and finding Resources
└── lib/         model calls, page fetching, image hosting, bounded HTTP, step retries
containers/
└── pdf-render/  draws a PDF's figures and cover
scripts/         checks against a real database
```

`contracts/` imports nothing from the rest of `src/`.

### Adding a source

1. Write its extractor in `src/acquire/` and list it in `URL_EXTRACTORS` in
   `src/acquire/index.ts`. It returns an `AcquiredResource` or `PlatformResource`
   (`types.ts`).
2. If its items have ids of their own, add the platform's name in
   `src/contracts/resource-kinds.ts`, its URL pattern in
   `src/contracts/resource-url.ts`, and the name to the database's CHECK
   constraints.
3. If its new entries are in no feed, add a reader in `src/monitors/` and a column
   to `monitors` for what it reads.

Judging, writing and the follow-ups need no change.

### Working on it

- `pnpm run typecheck` checks the types. `pnpm lint` needs a shared config that
  is only in commonplot's own repository.
- `scripts/check-sql-schema.mjs` plans every SQL statement against a migrated
  database, and `scripts/check-persist-replay.mjs` checks that writing twice
  equals writing once. Both take `DATABASE_URL`.
- Workflows replay finished steps from their stored results. When a step's
  result changes shape, raise the version in its name (`…-v2` to `…-v3`).
- Each run logs one `ingest_run` line with its outcome and how long each step
  took.

## Self-hosting

Core is one part of commonplot, not a product that runs alone. The database
schema, its migrations and the app are not published, so running it means
writing your own: the tables its SQL uses. Core knows no users: your app keeps
who asked for what, and names each request it makes.

To hear when a request is done, give your app a Worker entrypoint with
`requestsFulfilled(requestIds)` and bind it as `EVENTS`. Without one, take the
binding out of `cloudflare.config.ts` and read `resource_requests` instead.

You also need a Cloudflare account, PostgreSQL and Docker, which builds the
container on deploy.

1. **Create what `cloudflare.config.ts` names**, and put your own names and ids
   in it:
   - a Hyperdrive for your database
     ```bash
     pnpm exec cf hyperdrive create --body '{"name":"commonplot-db","origin":{"scheme":"postgres","host":"…","port":5432,"database":"…","user":"…","password":"…"}}'
     ```
   - an R2 bucket, and the search Queue with its dead-letter Queue
   - a Vectorize index for bge-m3 (1024 dimensions, cosine) with metadata
     indexes on `role`, `kind` and `published_at`, made before any vector is
     written ([runbook](CORPUS_VECTORS_RUNBOOK.md))
   - two AI Gateways: `core-ingest`, and `product-ai` with your OpenRouter key
     stored on it
2. **Set the secrets**
   ```bash
   pnpm exec cf workers secrets update <NAME> --worker newsence-core --type secret_text --text <value>
   ```

   | Secret | Used for |
   | --- | --- |
   | `MISTRAL_API_KEY` | Reading PDFs, billed by the page |
   | `OPENALEX_API_KEY` | Papers: their records, references and PDFs |
   | `YOUTUBE_API_KEY` | A video's details |
   | `FASTINO_API_KEY` | Finding names for entities |
3. **Deploy**
   ```bash
   pnpm install
   pnpm exec cf deploy
   ```

To run it locally, use `pnpm dev`.

## Using commonplot from Claude or ChatGPT

commonplot's MCP server is at `https://www.commonplot.co/api/mcp` (sign in with
a commonplot account). The [plugin](plugins/commonplot) adds the skills that
tell the assistant when to use it. Guide:
[docs.commonplot.co](https://docs.commonplot.co/user/chatgpt-and-claude/).

## License

The engine is source-available under the
[PolyForm Noncommercial License 1.0.0](LICENSE.md): free for personal,
research, educational and nonprofit use; commercial use is not permitted.
The [plugin](plugins/commonplot) is [MIT](plugins/commonplot/LICENSE).
