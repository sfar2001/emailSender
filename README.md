# Postwerk

**Personalised bulk email that sends one separate message per person and tracks each delivery.**

Import a list from Excel, CSV or JSON, or find businesses on OpenStreetMap. Write one
message with placeholders, or a different one for each person. Send it through your
own mailbox. Each recipient gets their own email: no CC, no BCC, and nobody sees the
rest of the list.

The UI is in German and English. It is built with Node and Express, and stores data in
Postgres or a local JSON file.

```
Excel / CSV / JSON ──┐
OpenStreetMap finder ┼─▶  browser: parse, map columns, validate, preview
Manual entry ────────┘               │  batches of 10
                                     ▼
                       POST /api/campaigns/:id/send   (holds the SMTP password)
                                     │
                                     ▼
                         your SMTP mailbox ──▶ recipients
                                     │
                  bounce reports come back to the same mailbox
                                     │
                       IMAP scan ──▶ status per recipient
```

---

## Features

- **Import from anywhere.** `.xlsx`, `.xls`, `.csv`, `.json` or pasted text. The file is
  parsed in the browser and never uploaded. Columns are matched automatically for English
  and German headers (`E-Mail`, `Firma`, `Vorname`/`Nachname`…), and you can correct each
  match before anything is added.
- **Company finder.** Search a business type in a place ("hairdressers in Freiburg"). Data
  comes from Nominatim and Overpass. Only emails that businesses published themselves in
  OpenStreetMap are used, with no scraping. You review each result before adding it.
  Addresses you have already contacted are flagged.
- **Two writing modes.** One shared message with `{{name}}`, `{{first_name}}`,
  `{{last_name}}`, `{{client}}` and `{{email}}` placeholders, or a hand-written message per
  recipient.
- **WYSIWYG composer.** Write in a large email canvas. Start from a ready-made DE/EN
  template if you like. The HTML signature is saved to the database once and loaded on
  every device.
- **Honest delivery tracking.** Bounce reports are read back over IMAP. There is no
  tracking pixel (see [below](#what-the-statuses-mean)).
- **Contacts and history.** Look up any address to see what it received and when, and add
  it back to a send in one click.
- **Safe by default.** A rolling 24-hour send cap, throttling between messages, an automatic
  suppression list for addresses that bounced, `List-Unsubscribe` and
  `Auto-Submitted` headers, and CSV and JSON export.
- **White-label.** Set `BRAND_NAME`, `BRAND_TAGLINE` and `APP_CREATOR` to rebrand it.
  It has light and dark themes.

## What the statuses mean

Ordinary mailboxes have no delivery webhooks, so the app reports only what it can know:

| Status | Meaning | Certainty |
|---|---|---|
| `sent` | your mail server accepted the message | certain |
| `presumed delivered` | no bounce arrived within the grace window (15 min by default) | high, not absolute |
| `bounced` | a delivery failure report came back | certain |
| `failed` | the message never left (bad login, rejected address, quota) | certain |

There is no open tracking on purpose. Apple Mail pre-loads images and counts opens nobody
made, and readers with images turned off are never counted. Either way the tick would mean
nothing.

---

## Quick start

Requires **Node 18.17+**.

```bash
git clone https://github.com/sfar2001/emailSender.git
cd emailSender
npm install
cp .env.example .env     # Windows: copy .env.example .env, then edit it
npm run check-smtp       # tests your mail login without sending anything
npm start                # → http://localhost:8899
```

Open the URL the terminal prints and sign in with `APP_PASSWORD`. If port 8899 is busy,
the server moves to the next free port and prints that port. Opening
`public/index.html` straight from disk won't work, because the page needs the API.

### Mail account

Any SMTP mailbox works. Put its details in `.env`:

```env
SMTP_HOST=smtp.example.com
SMTP_PORT=465            # or 587 with SMTP_SECURE=false
SMTP_SECURE=true
SMTP_USER=you@example.com
SMTP_PASS=...
FROM_NAME=Your Name
IMAP_HOST=imap.example.com   # same mailbox; used to read bounces
```

**Gmail:** turn on 2-Step Verification and create an
[App Password](https://myaccount.google.com/apppasswords). Use it as `SMTP_PASS`
(`smtp.gmail.com:587`, `SMTP_SECURE=false`), and enable IMAP in Gmail's settings.
A free Gmail account allows about 500 recipients a day.
**Outlook.com:** personal accounts are OAuth-only, so plain SMTP usually fails.

Every setting is documented in [.env.example](.env.example).

---

## Deploy

| Host | Storage | Bounce scan |
|---|---|---|
| **Vercel** + Neon | `DATABASE_URL` is required (no disk) | daily cron → `GET /api/scan` (`CRON_SECRET`) |
| **Railway** | Postgres plugin, or a volume at `/app/data` | background timer, every 2 min |
| Render / Fly / VPS | `DATABASE_URL`, or a disk at `./data` | background timer |

[DEPLOY.md](DEPLOY.md) walks through GitHub, then Neon, then Vercel, step by step.
Before going public, also go through the checklist in [SECURITY.md](SECURITY.md).

## Storage

With `DATABASE_URL` empty, the app keeps its data in a JSON file in `DATA_DIR`. That's
fine locally and up to a few thousand rows. With `DATABASE_URL` set, it uses Postgres.
Tables are created and migrated on boot, so you never run a migration by hand.

| Table | Holds |
|---|---|
| `campaigns` | one row per send: subject, body, mode, total |
| `messages` | one row per recipient: status, bounce reason, timestamps |
| `contacts` | saved leads with category and location, used to skip duplicates in the finder |
| `meta` | the IMAP scan bookmark and the saved signature |

```sql
-- addresses that bounced: clean them out of your source list
SELECT DISTINCT email, bounce_reason FROM messages WHERE status = 'bounced';
```

## Security

The app is built to be deployed publicly. It has one shared password (at least 12
characters, enforced) with a per-IP lockout, per-IP rate limits, a strict
Content-Security-Policy with no CDN (SheetJS is vendored), parameterised SQL,
escaped output, a sandboxed preview, and protection against CSV formula injection.
See [SECURITY.md](SECURITY.md).

`.env` is gitignored. Keep it that way: it holds a password that can send mail as you.

---

## API

Every route needs the `x-app-password` header except `health`, `bootstrap` and `login`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/health` | liveness probe |
| `GET` | `/api/bootstrap` | config problems to show on the login screen |
| `POST` | `/api/login` | check the password |
| `GET` | `/api/status` | sender, quota left, tracking state (`?probe=1` also tests SMTP) |
| `POST` | `/api/campaigns` | validate and queue a campaign (sends nothing) |
| `POST` | `/api/campaigns/:id/send` | send one batch of `messageIds` |
| `GET` | `/api/campaigns`, `/api/campaigns/:id` | recent campaigns; per-recipient status |
| `GET`/`POST` | `/api/scan` | scan the mailbox for bounces (also accepts `Bearer $CRON_SECRET`) |
| `POST` | `/api/verify-smtp` | test the SMTP login |
| `GET`/`POST` | `/api/find-companies[/categories]` | OpenStreetMap company finder |
| `GET`/`POST` | `/api/contacts`, `GET /api/contact-history` | saved contacts and per-address history |
| `GET`/`PUT` | `/api/signature` | the saved email signature |

Creating a campaign and sending it are separate steps. The browser sends the batches
one by one, so the progress bar is accurate and no single request can hit a serverless
timeout.

## Project layout

```
server.js           Express app and graceful shutdown
api/index.js        Vercel entry point
src/config.js       every env var, validated in one place
src/routes.js       the HTTP API
src/store.js        JSON-file and Postgres drivers behind one interface
src/mailer.js       SMTP transport and readable error messages
src/template.js     {{placeholder}} rendering, text↔HTML
src/bounces.js      IMAP scan and delivery-report parsing
src/finder.js       OpenStreetMap company finder
src/ratelimit.js    login lockout and request limits
public/             the four-step UI (app.js, i18n.js, templates.js, styles.css)
scripts/            check-smtp, scan-bounces
samples/            test lists for the importer
```

```bash
npm run dev            # restart on file changes
npm run check-smtp     # test the login, send nothing
npm run scan-bounces   # run one bounce scan and print the result
```

## Troubleshooting

| Symptom | Cause |
|---|---|
| `SMTP rejected the login` | wrong password; Gmail needs an App Password, not the account password |
| `IMAP login failed` | IMAP is off in the mailbox settings |
| Everything stays `sent` | the grace window hasn't passed yet; press **Check for bounces now** |
| Data resets after a redeploy | `DATABASE_URL` isn't set on a host with no disk |
| Sends time out on Vercel | lower `BATCH_SIZE` to 5 and `SEND_DELAY_MS` to 800 |

---

Built by **Adam Sfar**.
