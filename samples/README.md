# Test data

Two throwaway lists for trying the importer. The addresses use `example.com`,
which is reserved for examples and never delivers — safe to import and preview,
just don't actually send to them.

## `test-list.csv`

Deliberately messy, to exercise every part of the importer:

| Row | What it tests |
|---|---|
| line 1 `Kundenliste Q3 2026` | a title line above the real header — header-row detection should skip it |
| `;` separators | German Excel delimiter — should be detected automatically |
| `Vorname` + `Nachname` | two name columns joined into `{{name}}` |
| `E-Mail`, `Firma` | German headers matched to email and client |
| `anna.weber@example.com` twice | duplicate detection |
| `nicht-gueltig` | invalid address, flagged and excluded |

Expected: **3 sendable**, 1 duplicate, 1 invalid.

## `test-list.json`

The clean case — already named `name` / `email` / `client`, so no column
mapping is needed.
