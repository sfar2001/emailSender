# Deploy tonight — GitHub → Neon → Vercel

Follow top to bottom. Values you can copy are in code blocks. Anything in
`<angle brackets>` you replace. ⏱ ~40 minutes.

---

## Step 1 — Rotate the Gmail App Password (2 min) 🔒

The current App Password has been shared in chat, so make a fresh one for
production.

1. Sign in to Google **as `sfar.adam@esprit.tn`**.
2. Go to <https://myaccount.google.com/apppasswords>.
3. Create one named `Email Sender Prod` → copy the 16 characters → **remove the
   spaces**. This is your new `SMTP_PASS`.
4. (Optional but tidy) delete the old App Password from that same page.

Keep this value handy for Step 4.

---

## Step 2 — Push to GitHub (5 min) 🐙

The repo is already initialised and committed locally (`.env` is excluded).

**Option A — GitHub website:**
1. Create a new **private** repo at <https://github.com/new> named
   `email-sender`. Do **not** add a README/`.gitignore` (we have them).
2. Back in the project terminal:
   ```bash
   git remote add origin https://github.com/<your-username>/email-sender.git
   git push -u origin main
   ```

**Option B — GitHub CLI (if installed):**
```bash
gh repo create email-sender --private --source=. --push
```

Confirm on GitHub that **`.env` is NOT in the file list** (only `.env.example`).

---

## Step 3 — Create the database (Neon Postgres) (5 min) 🗄️

Vercel has no disk, so delivery data must live in Postgres.

1. Sign up at <https://neon.tech> (free tier).
2. Create a project (any name, e.g. `email-sender`).
3. On the dashboard, open **Connection Details** and copy the
   **Pooled connection** string (the host contains `-pooler`). It looks like:
   ```
   postgresql://<user>:<pass>@ep-xxxx-pooler.<region>.aws.neon.tech/neondb?sslmode=require
   ```
   > Use the **pooled** string, not the direct one — serverless functions open
   > many short-lived connections and the pooler is built for that.

Keep it for Step 4 (`DATABASE_URL`). The tables build themselves on first boot.

---

## Step 4 — Deploy on Vercel (15 min) ☁️

1. Sign in at <https://vercel.com> with your GitHub account.
2. **Add New → Project → Import** your `email-sender` repo.
3. Framework preset: **Other**. Leave build/output settings empty — `vercel.json`
   already configures everything (the Express app runs as one function, static
   files included, and a daily cron hits `/api/scan`).
4. Before clicking Deploy, open **Environment Variables** and add all of these
   (Production scope):

   | Name | Value |
   |---|---|
   | `APP_PASSWORD` | `<strong password — provided separately, never commit it>` |
   | `SMTP_HOST` | `smtp.gmail.com` |
   | `SMTP_PORT` | `587` |
   | `SMTP_SECURE` | `false` |
   | `SMTP_USER` | `sfar.adam@esprit.tn` |
   | `SMTP_PASS` | `<the new 16-char App Password from Step 1>` |
   | `FROM_NAME` | `No Reply` |
   | `IMAP_ENABLED` | `true` |
   | `IMAP_HOST` | `imap.gmail.com` |
   | `IMAP_PORT` | `993` |
   | `DATABASE_URL` | `<the Neon pooled string from Step 3>` |
   | `CRON_SECRET` | `<random 32-char string — provided separately>` |
   | `NODE_ENV` | `production` |
   | `BATCH_SIZE` | `5` |
   | `SEND_DELAY_MS` | `800` |
   | `DAILY_SEND_LIMIT` | `400` |

   Optional branding (defaults are fine): `BRAND_NAME`, `BRAND_TAGLINE`,
   `APP_CREATOR=Adam Sfar`.

   > Secrets are intentionally **not** written in this file — it lives in the
   > repo. Use the `APP_PASSWORD` and `CRON_SECRET` values handed to you
   > separately, or generate your own (e.g. `openssl rand -base64 24`).

5. Click **Deploy**. When it finishes you get a URL like
   `https://email-sender-xxxx.vercel.app`.

> Save your live admin password (the `APP_PASSWORD` above) in a password
> manager.

---

## Step 5 — Live smoke test (10 min) 🔥

1. Open the Vercel URL. You should see the sign-in screen with the logo and
   “Created by Adam Sfar”.
2. Sign in with your `APP_PASSWORD`.
3. Top bar should show **Store: postgres** and **Tracking on**. If it says
   `file`, `DATABASE_URL` didn’t take — re-check Step 4.
4. Import [samples/test-list.csv](samples/test-list.csv), or add yourself
   manually, and send a tiny campaign to one of your `adamsfar123+...@gmail.com`
   aliases.
5. It should arrive in your inbox. Press **Check for bounces now** to force a
   tracking update (the automatic scan runs once a day on the free plan).

Done — the app is live. 🎉

---

## Known limits on the free Vercel plan

- **Bounce tracking auto-refreshes once per day** (Hobby cron limit). Use the
  **Check for bounces now** button for an on-demand update anytime.
- **Vercel Hobby is non-commercial** — fine for personal use. For a company/paid
  use, move to a paid plan or Railway.
- The sender is a Gmail address, so recipients see `No Reply
  <sfar.adam@esprit.tn>` and you’re capped at ~500 sends/day. For real volume,
  add your own domain + a provider (Resend/SES) — a small `.env`-only change.

## If something breaks

| Symptom | Fix |
|---|---|
| Sign-in returns 503 | `APP_PASSWORD` missing or under 12 chars in Vercel env |
| Store shows `file`, data resets | `DATABASE_URL` not set / wrong |
| “SMTP rejected the login” | `SMTP_PASS` isn’t the new App Password (spaces removed) |
| Tracking never updates | `CRON_SECRET` unset, or just press *Check for bounces now* |
| Send seems to hang | lower `BATCH_SIZE` to 3, `SEND_DELAY_MS` to 600 |
