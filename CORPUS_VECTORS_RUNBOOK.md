# Corpus Vectors Operations

Operational limits and backfill commands for Vectorize index `newsence-corpus-vectors-v1` (Core binding `CORPUS_VECTORS`):

- **Vectorize limits**: metadata indexes must exist before vectors are written (new indexes only cover subsequent writes); max 100 deletes, 20 reads, 500 upserts, and 50 matches with metadata per call.
- **Model or chunking change**: create a new `-v2` index, run a backfill into it, then switch the binding.
- **Words**: each sync also writes the Resource's `resource_content.search_words`, so the backfill below fills that column too.
- **Backfill speed**: it queues 100 Resources every 30 seconds for the sync queue's one consumer, about 2.5 hours for 30,000. New Resources take their turn between pages.

```sh
pnpm exec cf workflows instances create newsence-corpus-vectors-backfill \
  --body '{"instance_id":"corpus-search-backfill-v3","params":{}}'

pnpm exec cf workflows instances get corpus-search-backfill-v3 \
  --workflow-name newsence-corpus-vectors-backfill

pnpm exec cf vectorize info newsence-corpus-vectors-v1
```
