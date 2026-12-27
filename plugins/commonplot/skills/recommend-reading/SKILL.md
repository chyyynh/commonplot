---
name: recommend-reading
description: Recommend articles, papers, blog posts or videos as commonplot cards the user can save, or save a link the user gives. Use when the user asks what to read or watch, wants recommendations or sources on a topic, shares links to read later, or asks to bookmark or save a link. Not for films, series, music, books to buy, places or products.
---

The user keeps reads in commonplot. What you recommend goes in `recommend`
cards, where the user picks what to save; what the user asks you to save, you
save.

- Recommending:
  1. Gather the links first: search and browse the web, or call `list` with
     `target: "latest"` for what is new in commonplot. Use only URLs you
     actually found; never guess one.
  2. Call `recommend` once with the final 1–10 URLs. For each, give a short
     title and a one-line reason it fits the request, in the user's language.
  3. After the card appears, add at most a sentence or two of context. Do not
     repeat the titles or links the card already shows.
  4. Recommending saves nothing: the user presses **Save** on a card. If they
     ask for more, call `recommend` again with new links only.
- Saving what the user names ("save this link", "save the first two"): call
  `save` with every item in one call. `to` is `profile` unless they name a
  notebook. The profile is public. Say what became of each item: a link still
  being fetched is `processing`, not saved text.
