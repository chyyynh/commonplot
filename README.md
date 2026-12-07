<div align="center">

# commonplot core

**The ingestion engine behind [commonplot.co](https://www.commonplot.co)**

[![License: PolyForm Noncommercial](https://img.shields.io/badge/License-PolyForm%20Noncommercial-orange.svg)](LICENSE.md)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Website](https://img.shields.io/badge/commonplot.co-live-00c853)](https://www.commonplot.co)

[English](README.md) | [繁體中文](README.zh-TW.md)

</div>

A Cloudflare Worker that turns links, feeds and uploaded PDFs into readable
Resources: it fetches and parses the source, resolves its identity (a paper's
DOI, a video's channel, a post's author), writes it to Postgres, then derives
summaries, entities, translations and search vectors.

This repository also holds the [commonplot plugin](plugins/commonplot) for
Claude and ChatGPT.

## Sources

| Input | How it is acquired |
| --- | --- |
| Web page | Fetch, follow redirects, extract the article as its document tree; a PDF response goes to the PDF parser |
| PDF (link or upload) | Mistral OCR for text, tables, formulas, figure boxes and bibliography; a small Cloudflare Container (pdf.js) draws the figures; first-page identifiers resolved through OpenAlex or Crossref |
| Paper | DOI, arXiv or OpenAlex identity → OpenAlex metadata; full text from arXiv's PDF or an open-access PDF; references searched on Crossref |
| X / Twitter | FxTwitter: post or article, media, and the link it shares |
| YouTube | Video metadata, transcript and chapters |
| Hacker News | A story's or comment's own text |
| LessWrong | GraphQL post as Markdown |
| RSS / Atom / JSON Feed | Each entry enters as a link |

## How it works

```mermaid
flowchart LR
  subgraph Entry
    cron["cron every 5 min<br/>due monitors:<br/>feeds, YouTube, X"]
    web["Web (service RPC)<br/>import a link or<br/>an uploaded PDF"]
    resync["resyncResource"]
  end

  admit["admitRequests<br/>one row per request in<br/>resource_requests;<br/>one acquisition per target,<br/>the rest wait for it"]

  subgraph wf["ResourceProcessingV2Workflow"]
    direction TB
    acquire["acquire and resolve<br/>platform adapter"]
    commit["one transaction:<br/>original, identifiers, links,<br/>pending derivations"]
    derive["summary cards and entities"]
    acquire --> commit --> derive
  end

  pg[("Postgres")]
  queue["resource-search-sync<br/>Queue + DLQ"]
  vec[("Vectorize<br/>bge-m3")]
  tr["ResourceDerivationWorkflow"]
  app["Web: file the Resource<br/>for the user who asked"]

  sweep["same cron:<br/>stalled requests,<br/>due derivations,<br/>entity matching"]
  dw["ResourceDerivationWorkflow"]
  reader["Web: a reader asks<br/>for a translation"]

  cron --> admit
  web --> admit
  resync -.-> admit
  admit --> wf
  commit --> pg
  derive --> pg
  wf --> queue --> vec
  wf --> tr
  wf --> app
  wf -. "linked subject<br/>(the article a post shares)" .-> admit
  reader --> tr
  sweep --> wf
  sweep --> dw --> pg
```

- **One intake.** Monitors, user imports, resyncs and linked subjects all go
  through `admitRequests`. Requests for the same target share one acquisition;
  a monitor's failed request is retried after a doubling wait (`retry_after`).
- **The original first.** The Workflow writes the original and the
  derivations it needs in one transaction, so a written Resource always has its
  pending work recorded. A derivation that fails records `retry_at`; the cron
  sweep restarts it in `ResourceDerivationWorkflow`.
- **Follow-ups run independently.** Search vectors go through a Queue,
  translations through their own Workflow, and paper references through
  Crossref. One failing does not undo the Resource or the others.
- Every run logs one `ingest_run` line with its outcome and each step's time.

## Layout

`src/` is grouped by what the code does to a Resource. `contracts/` imports
nothing outside itself, which is what lets other Workers read it.

```
src/
├── contracts/   schemas and pure rules: resource identity, kinds, languages, Markdown
├── lib/         shared clients and limits: AI Gateway, Jev, page fetching, image hosting, bounded HTTP, Workflow steps
├── acquire/     one file per platform; `paper/` reads PDFs (Mistral OCR, the PDF renderer) and resolves references (Crossref)
├── judge/       what Jev is asked about a document: what it is, its language, its quality, what its site added
├── derive/      what is made from a stored original: summaries, entities, translations, and the Workflow that runs them
├── ingest/      request intake and the processing Workflow
├── store/       persistence: requests, resources, derivations, entities, references, monitors
├── monitors/    feed and X monitors and their runner
├── search/      corpus vectors, the Queue consumer, retrieval, backfill
└── index.ts     service RPC, cron and Queue entrypoints
```

### Adding a platform

1. An adapter in `src/acquire/`, called from `src/acquire/index.ts`, that
   turns the provider's data into the shared acquired-resource contract.
2. Its identity: the URL pattern in `src/contracts/resource-url.ts`, its `kind`
   and `platform` in `src/contracts/resource-kinds.ts`, with a matching
   database constraint.
3. Optionally a monitor in `src/monitors/` and its kind in
   `src/contracts/monitors.ts`, if new entries are not already in a feed.

The Workflow, persistence and follow-ups need no change.

## Self-hosting

Requirements: a Cloudflare account, PostgreSQL, and Docker (the PDF
renderer's container is built on deploy). The database schema and migrations are part of
the commonplot app, which is not published.

1. **Hyperdrive** pointing at your database; put its id in `cloudflare.config.ts`.
   ```bash
   pnpm exec cf hyperdrive create --body '{"name":"commonplot-db","origin":{"scheme":"postgres","host":"…","port":5432,"database":"…","user":"…","password":"…"}}'
   ```
2. **Secrets**
   ```bash
   pnpm exec cf workers secrets update <NAME> --worker newsence-core --type secret_text --text <value>
   ```
3. **Deploy.** Workflows, the Queue and the container are created from
   `cloudflare.config.ts`.
   ```bash
   pnpm install
   pnpm exec cf deploy
   ```

Run locally with `pnpm dev`, then `curl "localhost:8787/__scheduled?cron=*/5+*+*+*+*"` to run the cron once.

| Secret | Used for |
| --- | --- |
| `YOUTUBE_API_KEY` | YouTube metadata and channel monitors |
| `OPENALEX_API_KEY` | Paper metadata and open-access full text |
| `MISTRAL_API_KEY` | Reading every PDF (Mistral OCR, billed per page) |
| `FASTINO_API_KEY` | Entity extraction |

| Binding | Purpose |
| --- | --- |
| `HYPERDRIVE` | Postgres |
| `R2` | Uploaded and fetched PDFs and their parsed documents |
| `AI` | AI Gateway (summaries, translations) and Workers AI embeddings |
| `IMAGES` | Hosted previews and avatars |
| `CORPUS_VECTORS` | Vectorize index for search and related Resources ([runbook](CORPUS_VECTORS_RUNBOOK.md)) |
| `RESOURCE_SEARCH_SYNC_QUEUE` | Vector sync after each write |
| `APP` | The commonplot app's `DomainRpc`, to file imported Resources |

Check changes with `pnpm lint` and `pnpm run typecheck`.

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
