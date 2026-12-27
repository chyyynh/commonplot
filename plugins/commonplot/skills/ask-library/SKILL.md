---
name: ask-library
description: Answer from what the user saved, highlighted or wrote in commonplot. Use when the user mentions something they saved, read or bookmarked, asks what they saved recently or what they highlighted, asks about a notebook or document of theirs, or wants a summary, comparison or quote from them.
---

1. Find the item:
   - By topic: `search` with `scope: "library"` and a few words from it. The
     library is everything the user keeps: saves, notebook sources, and items
     they highlighted or wrote notes on.
   - By time: `list` with `target: "library"`; `since` and `until` are dates
     ("this week" is since seven days ago). `unfiled: true` lists what is in no
     notebook yet.
   - Highlights and notes: `list` with `target: "highlights"`.
   - A notebook or document: `list` with `target: "notebooks"`, then `fetch`
     the notebook's id to see its documents and sources.
   Pick the matching entries by title, source and kind. Send `nextCursor` back
   as `cursor` only when the item is not on the page and later pages could
   hold it.
2. Call `fetch` with each chosen entry's `id`. Long text comes in parts:
   repeat with `metadata.nextCursor` as `cursor` until it is null. To read only
   around a passage a search returned, pass it as `around`.
3. Answer from the text you read and name the item it came from. When the
   user asks what else connects to it, use `metadata.connections`, and fetch a
   connection's id to read it. If `metadata.contentAvailable` is false, say
   the text is not stored; do not invent it.
4. When the user asks for a list of their items, write it as text with a link
   to each. Cards are for recommending something new.

If nothing matches, say so and offer to look further back instead of guessing.
