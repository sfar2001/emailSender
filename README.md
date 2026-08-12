# Email Sender

Send one **personalised, separate** email to every person on a list — imported from
Excel, CSV or JSON, or typed in by hand — and track per-recipient delivery.

Nobody sees anybody else: there is no CC and no BCC. Each recipient gets their own
message addressed only to them.

```
Excel / CSV / JSON  ─┐
Manual entry        ─┼─▶  browser (parse, map, validate, preview)
Pasted text         ─┘              │  batches of 10
                                    ▼
                            /api/campaigns/:id/send   ← holds the SMTP password
                                    │
                                    ▼
                             your Gmail / SMTP  ──▶  recipients
                                    │
                       bounce reports land back in your mailbox
                                    │
                            IMAP scan every 2 min  ──▶  status per recipient
```

---

## What "confirmed" honestly means

Gmail and Outlook are mailboxes, not sending platforms — they provide no delivery
webhooks. So the app reports exactly what is knowable and nothing more:

| Status | Meaning | Trust |
|---|---|---|
| `sent` | your mail server accepted the message | certain |
| `presumed delivered` | no failure report came back within the grace window (15 min default) | very high, not absolute |
| `bounced` | a delivery report came back — the address is dead, full or blocking you | certain |
| `failed` | the message never left your account (bad login, rejected recipient, quota) | certain |

There is deliberately **no open tracking**. Tracking pixels both over- and
under-count — Apple Mail pre-loads images and reports opens nobody made, while
anyone with images off reports none despite reading. It would be a green tick that
means nothing.

---

## Quick start

```bash
npm install
cp .env.example .env      # then edit .env  (Windows: copy .env.example .env)
npm run check-smtp        # proves your login works before you send anything
npm start                 # http://localhost:8899
```

Open the URL **the terminal prints**, enter `APP_PASSWORD`, and work down the four
steps.

The default port is 8899, not 3000 — 3000 is contested on most dev machines. If
8899 is busy too, the server moves up (8900, 8901…) and prints the port it
actually bound, so always trust the terminal over this README.

> Opening `public/index.html` by double-clicking it will **not** work — you get
> "Failed to fetch", because the page needs the API behind it. Always go through
> the `http://localhost:…` URL.

---

## Gmail setup (the only fiddly part)

Gmail refuses your normal password over SMTP. You need an **App Password**:

1. Turn on 2-Step Verification: <https://myaccount.google.com/signinoptions/two-step-verification>
2. Create an App Password: <https://myaccount.google.com/apppasswords> → pick "Mail" → copy the 16 characters.
3. Put it in `.env` as `SMTP_PASS` (spaces are fine to remove).
4. In Gmail → Settings → *Forwarding and POP/IMAP* → **enable IMAP** (needed for bounce tracking).

```env
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=you@gmail.com
SMTP_PASS=abcdefghijklmnop
FROM_NAME=No Reply
REPLY_TO=
```

**About the `noreply@` look.** Gmail forces the visible address to be your own
account, so a free Gmail cannot send as `noreply@yourdomain.com`. The closest you
get is a display name — recipients see `No Reply <you@gmail.com>`. Change
`FROM_NAME` to whatever you want them to see. Every message also carries
`Auto-Submitted: auto-generated`, which stops well-behaved out-of-office replies
from flooding back.

If you later add a domain of your own, switch `SMTP_*` to a real provider (Resend,
Postmark, Amazon SES, Brevo) and set `FROM_NAME` / `FROM_EMAIL` — nothing else
changes.

### Outlook

Personal `@outlook.com` / `@hotmail.com` accounts have moved to OAuth-only for
third-party apps, so plain SMTP usually fails there. A Microsoft 365 *work*
account can still work if an admin has enabled SMTP AUTH:

```env
SMTP_HOST=smtp.office365.com
SMTP_PORT=587
```

---

## Accepted input

| Source | Notes |
|---|---|
| `.xlsx`, `.xls` | multiple worksheets supported; pick the sheet and the header row |
| `.csv`, `.txt` | delimiter auto-detected (`,` `;` tab), quoted fields and UTF-8 BOM handled |
| `.json` | array of objects, `{ "recipients": [...] }`, or a plain array of address strings |
| Paste box | `Anna Weber <anna@kunde.de>, Kunde GmbH` · `thomas@firma.at` · one per line |
| Manual form | for one or two people |

Column matching is guessed automatically and works on English *and* German
headers (`E-Mail`, `Kunde`, `Firma`, `Ansprechpartner`, `Vorname`/`Nachname`…).
Every guess is shown as a dropdown you can correct, with a five-row preview
before anything is added. First and last name columns can be joined into one.

The file is parsed **inside the browser** — it is never uploaded. Only the final
recipient rows reach the server.

Duplicate addresses and malformed addresses are flagged and excluded
automatically, both in the browser and again server-side.

## Two sending modes

Step 3 offers a choice, and it changes what gets stored and sent:

**1. One message for everyone** (`mode: 'template'`)
Written once. Placeholders fill in per person, so everyone gets the same letter with
their own name and company. The campaign row holds the text; message rows leave
`subject`/`body` null.

**2. A different message for each person** (`mode: 'individual'`)
Pick a recipient from the list on the left, write their own subject and body, move to
the next. The tick beside each name shows who is done, and the send button stays
disabled while anyone is still empty — a blank email is worse than a late one.
Each message row carries its own `subject`/`body`.

Placeholders work in both modes. **Copy shared message into the empty ones** seeds
every unwritten recipient from the shared editor with placeholders already resolved,
so you can start from a common draft and then edit individuals — which is usually
faster than writing each from scratch.

Both modes send **one separate email per recipient**. The difference is only whether
the text is shared, never whether recipients can see each other.

## Placeholders

Usable in the subject and the body:

`{{name}}` · `{{first_name}}` · `{{last_name}}` · `{{client}}` · `{{email}}`

Unknown placeholders are left untouched rather than silently emptied, and the
preview warns you about them — along with telling you how many recipients have no
name or no client value.

---

## Deploying

### Railway — recommended

No function time limits, a real background bounce scanner, and Postgres in the
same project.

1. Push this folder to GitHub, then **New Project → Deploy from GitHub repo**.
2. Add the `.env` values under **Variables** (not `PORT` — Railway sets it).
3. For durable data, either add the Postgres plugin and set `DATABASE_URL` to
   `${{Postgres.DATABASE_URL}}`, **or** mount a volume at `/app/data` and leave
   `DATABASE_URL` empty.

Health check is already wired to `/api/health`.

### Vercel

Works, with two required adjustments — there is no writable disk and no
long-running process:

1. `DATABASE_URL` **must** be set (Neon, Supabase or Vercel Postgres). The app
   refuses to pretend otherwise and will tell you so on the login screen.
2. Set `CRON_SECRET` to any random string. `vercel.json` already schedules
   `GET /api/scan` every 15 minutes, which is what replaces the background scanner.
3. If sends time out, lower `BATCH_SIZE` to `5` and `SEND_DELAY_MS` to `800`.

```bash
npm i -g vercel && vercel --prod
```

### Render / Fly / any VPS

`npm start` is all it needs. Give it a disk mounted at `./data`, or set
`DATABASE_URL`.

---

## Storing the history — which database

The app ships with two drivers and picks automatically: a **JSON file** when
`DATABASE_URL` is empty, **Postgres** when it is set. Nothing else changes.

**Use Postgres, and use [Neon](https://neon.tech) or your host's own Postgres.**
Reasons, in order of how much they matter:

- The data is relational — one campaign, many messages — and the questions you will
  actually ask are joins ("which addresses bounced", "what did we send this client").
  SQL answers those in one line.
- Free tiers are more than enough. A message row is roughly 1 KB, so Neon's 0.5 GB
  holds on the order of **500,000 sends**.
- It works identically on Railway and Vercel, so the choice does not lock your host.
- The schema is created and migrated on boot. Point `DATABASE_URL` at an empty
  database and it builds itself, including adding columns to a database made by an
  older version of this app.

| Option | Verdict |
|---|---|
| **Neon Postgres** | Best on Vercel — serverless-friendly pooling, generous free tier. |
| **Railway Postgres** | Best on Railway — add the plugin, set `DATABASE_URL=${{Postgres.DATABASE_URL}}`, done. |
| **Supabase** | Fine. Same Postgres, plus a table browser you may like for eyeballing history. |
| JSON file (default) | Genuinely fine locally and up to a few thousand rows. Rewrites the whole file on every status update, and **cannot work on Vercel** — no disk. |
| SQLite | Needs a persistent disk (rules out Vercel) and a native module, and does not survive multiple instances. No reason to prefer it over a free Postgres. |
| MongoDB | Wrong shape for this. You would hand-roll the joins that Postgres gives you free. |
| Google Sheets / Airtable | Tempting as a "table you can look at", but rate-limited and non-transactional. Export CSV from the app instead. |

### Tables

Created automatically — you never run a migration by hand.

**`campaigns`** — one row per send
`id` · `created_at` · `subject` · `body` · `is_html` · `from_name` · `mode` · `total`

**`messages`** — one row per recipient, this is the useful table
`id` · `campaign_id` → campaigns · `email` · `name` · `client` · `subject` · `body` ·
`is_html` · `status` · `provider_message_id` · `error` · `bounce_type` ·
`bounce_reason` · `sent_at` · `updated_at`

**`meta`** — `key` · `value`, holds the IMAP scan bookmark so a restart does not
re-read the whole mailbox.

`subject`/`body` on a message are null in template mode and filled in individual
mode; everything reads them through one resolver, so both modes behave the same
downstream.

### Queries worth keeping

```sql
-- addresses that have ever bounced: clean these out of your source list
SELECT DISTINCT email, bounce_reason FROM messages WHERE status = 'bounced';

-- delivery rate per campaign
SELECT c.created_at, c.subject, c.mode,
       count(*) FILTER (WHERE m.status IN ('presumed_delivered','delivered')) AS delivered,
       count(*) FILTER (WHERE m.status = 'bounced') AS bounced,
       count(*) AS total
  FROM campaigns c JOIN messages m ON m.campaign_id = c.id
 GROUP BY c.id ORDER BY c.created_at DESC;

-- everything ever sent to one client
SELECT sent_at, email, subject, status FROM messages
 WHERE client = 'Kunde GmbH' ORDER BY sent_at DESC;
```

## Security

Hardened for a public deployment — see [SECURITY.md](SECURITY.md) for the full
list. In short: one strong shared password (≥ 12 chars, enforced) with per-IP
brute-force lockout, per-IP rate limiting, right-sized request bodies, a strict
Content-Security-Policy with SheetJS vendored locally (no CDN), parameterised
SQL, escaped output, a sandboxed preview, CSV formula-injection neutralisation,
a concurrency-safe daily send cap, and an automatic suppression list for
addresses that previously bounced.

Before deploying publicly, run through the checklist at the end of
[SECURITY.md](SECURITY.md) — most importantly a long random `APP_PASSWORD`,
`NODE_ENV=production`, HTTPS, and (on Vercel) `CRON_SECRET`.

## Sending limits and staying out of trouble

- A free Gmail account allows roughly **500 recipients per 24 h**; Workspace about
  2,000. `DAILY_SEND_LIMIT` defaults to a conservative 400 and is enforced over a
  rolling 24-hour window — a campaign that would exceed it is refused up front
  rather than half-sent.
- `SEND_DELAY_MS` (default 1200 ms) throttles between messages. Do not set it to 0;
  bursts are what triggers Google's rate limiter.
- Send yourself a test first — the **Send one test to myself** button uses the real
  template and the real placeholder values.
- If this is anything other than transactional mail, add an unsubscribe line and
  honour it. GDPR applies to the recipient list itself, not just the message.

---

## API

All routes need the `x-app-password` header, except `/api/health`,
`/api/bootstrap` and `/api/login`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | liveness probe |
| `GET` | `/api/bootstrap` | config problems for the login screen |
| `POST` | `/api/login` | check the password |
| `GET` | `/api/status` | sender identity, quota left, tracking state (`?probe=1` also tests SMTP) |
| `POST` | `/api/campaigns` | validate + queue a campaign; sends nothing |
| `POST` | `/api/campaigns/:id/send` | send one batch of `messageIds` |
| `GET` | `/api/campaigns/:id` | per-recipient status |
| `GET` | `/api/campaigns` | recent campaigns with status tallies |
| `POST`/`GET` | `/api/scan` | read the mailbox for bounces (also accepts `Bearer $CRON_SECRET`) |
| `POST` | `/api/verify-smtp` | test the SMTP login |

Creating and sending are separate on purpose: the browser drives the batches, so
the progress bar reflects reality and no single request can hit a serverless
timeout.

---

## Troubleshooting

| Symptom | Cause |
|---|---|
| `SMTP rejected the login` | using the account password instead of a 16-char App Password, or 2-Step Verification is off |
| `IMAP login failed` | IMAP not enabled in Gmail settings, or a different App Password |
| Everything stuck on `sent` | tracking is off, or the grace window has not elapsed — press **Check for bounces now** |
| `Daily user sending quota exceeded` | Google has cut you off; wait ~24 h and lower `DAILY_SEND_LIMIT` |
| Excel file will not load | the SheetJS reader is blocked by a network filter — save as CSV instead |
| Status resets after redeploy on Vercel | `DATABASE_URL` is not set, so there is nowhere to persist |

Useful commands:

```bash
npm run check-smtp      # test the login, send nothing
npm run scan-bounces    # run one bounce scan and print the result
```

---

## Layout

```
server.js              express app + graceful shutdown
src/config.js          every env var, validated in one place
src/store.js           JSON-file driver | Postgres driver behind one interface
src/mailer.js          SMTP transport, personalised send, friendly error messages
src/template.js        {{placeholder}} rendering, text->HTML, HTML->text
src/bounces.js         IMAP scan, delivery-report parsing, status promotion
src/routes.js          the HTTP API
public/index.html      the four-step UI
public/app.js          import, mapping, validation, preview, batched sending
public/styles.css      light + dark theme
api/index.js           Vercel entry point
scripts/               check-smtp, scan-bounces
```

`.env` is gitignored. Keep it that way — it holds a password that can send mail as you.
