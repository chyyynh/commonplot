---
name: edit-notebooks
description: Work in the user's commonplot notebooks when they ask - create or rename a notebook, write or edit its documents, add or remove its sources, or arrange its page. Use only when the user asks to put, change or remove something in commonplot or in a notebook.
---

1. Find the notebook: call `list` with `target: "notebooks"` and match the name
   the user gave. If they named none, or several match, ask which one; never
   pick for them. Call `create_notebook` only when the user asks for a new
   notebook.
2. Before changing anything in it, `fetch` the notebook: it lists the
   documents and sources with their ids.
3. Do only what the user asked:
   - Notes or a report from this chat: `create_document` with a short title
     and the whole body in Markdown, at most 16,000 characters (split a longer
     report). Keep links to the sources you used.
   - Change a document: `fetch` the document, then `update_document` with
     targets copied from that read. Its earlier versions stay in its history.
   - Add items: `save` with the notebook's id as `to`, and every item in one
     call: `resource:` ids from `search`, `list` or `fetch`, or web links. An
     item only in a notebook does not show on the user's profile.
   - Remove: `unsave` takes sources out of the notebook; `delete_document`
     deletes a document. Name what will go before you call them.
   - Rename or describe it: `update_notebook`.
   - `delete_notebook` deletes only a notebook with no documents;
     for any other, tell the user to delete it in commonplot.
   - Arrange its page: call `preview_notebook` to see the page, then again with
     your `edits` to see how it would look, and fix gaps before you call
     `arrange_notebook` with the same edits and the version from the last
     preview. Name only what changes. Put what matters first and largest, group
     tiles under short headings, and keep the returned `undo`: passing it as
     `edits` puts the page back.
4. Say what changed and link the document or notebook from the result.

Never claim a change that a tool did not return.
