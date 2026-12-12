# Changelog

## 0.2.0

- **Text search in the filter box.** Type any text to find documents containing it in any field, at any depth. It ignores case and accents, needs every word to match, and falls back to close matches if there are no exact ones. MongoDB queries work as before.
- **Inline editing.** Double-click a field to edit it in place. Enter keeps the edit, and **Update** saves all of a document's edits together, or **Cancel** discards them. The hover edit button still opens the document in a tab.
- **Expand all and collapse all** on documents in the JSON and Tree views, shown only when there's something to expand or collapse.
- **The Tree view starts collapsed.**
- **Bracket autocompletion now works on keyboards that type `{` and `[` with Option or AltGr**, including French layouts.
- **Matching brackets are highlighted** next to the caret.
- **New tooltips** on all icon buttons, including disabled ones, with more descriptive text.
- Fixed selected text being invisible in query fields.

## 0.1.0

First version: connections, sidebar, collection viewer, query bar, natural-language search through Ollama, document editing, mongosh, Query Playground, schema and index inspection, explain plans, aggregation builder, and import and export.
