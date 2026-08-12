# Test data

Both files send only to **you**. Gmail delivers anything addressed to
`adamsfar123+anything@gmail.com` straight to `adamsfar123@gmail.com`, so you can
test sending to several "different" recipients and watch them all arrive in your
own inbox — each as its own separate email, addressed only to that one alias.

## `test-list.csv`

Deliberately messy, to exercise every part of the importer:

| Row | What it tests |
|---|---|
| line 1 `Kundenliste Q3 2026` | a title line above the real header — header-row detection should skip it |
| `;` separators | German Excel delimiter — should be detected automatically |
| `Vorname` + `Nachname` | two name columns joined into `{{name}}` |
| `E-Mail`, `Firma` | German headers matched to email and client |
| `+test1` appears twice | duplicate detection |
| `nicht-gueltig` | invalid address, flagged and excluded |
| `zzz-diese-adresse-gibt-es-nicht-987654@gmail.com` | **will bounce** — this is how you prove delivery tracking works |

Expected result: **4 sendable**, 1 duplicate, 1 invalid. Of the 4 sent, 3 arrive
in your inbox and 1 turns `bounced` within a minute or two.

## `test-list.json`

The clean case — already named `name` / `email` / `client`, so no mapping needed.

## Suggested test message

```
Subject:  Update for {{client}}, {{first_name}}

Hello {{first_name}},

this is a test of the sender. Your address is {{email}} and your
company is recorded as {{client}}.

Kind regards
Adam
```

Each arriving copy should show a different name and company — proof the
personalisation ran per recipient rather than one mail to everyone.
