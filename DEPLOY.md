# Deploy — GitHub → Neon → Vercel

Follow top to bottom. Anything in `<angle brackets>` you replace with your own
value. Account-specific values and secrets are **never written in this file** —
keep them in your local `.env` and in Vercel's env settings only.

---

## Step 1 — Push to GitHub 🐙

The repo is already initialised and committed (`.env` and the credentials PDF are
git-ignored).

```bash
git push origin main
```

Confirm on GitHub that **`.env` is NOT in the file list** (only `.env.example`).

---

## Step 2 — Create the database (Neon Postgres) 🗄️

Vercel has no disk, so delivery data must live in Postgres.

1. Sign up at <https://neon.tech> (free tier).
2. Create a project.
3. Open **Connection Details** → copy the **Pooled connection** string (host
   contains `-pooler`):
   ```
   postgresql://<user>:<pass>@ep-xxxx-pooler.<region>.aws.neon.tech/neondb?sslmode=require
   ```
   > Use the **pooled** string — serverless functions open many short-lived
   > connections and the pooler is built for that.

Keep it for Step 3 (`DATABASE_URL`). The tables build themselves on first boot.

---

## Step 3 — Deploy on Vercel ☁️

1. Sign in at <https://vercel.com> with GitHub.
2. **Add New → Project → Import** the `EM_APP` repo.
3. Framework preset: **Other**. Leave build/output empty — `vercel.json`
   configures everything (Express runs as one function; a daily cron hits
   `/api/scan`).
4. Open **Environment Variables** and add these. Fixed values are shown; the
   `<…>` ones come from your `.env` / were handed to you separately.

   | Name | Value |
   |---|---|
   | `APP_PASSWORD` | `<your web-app login password>` |
   | `SMTP_HOST` | `mail.romailer.de` |
   | `SMTP_PORT` | `465` |
   | `SMTP_SECURE` | `true` |
   | `SMTP_USER` | `<your sender email address>` |
   | `SMTP_PASS` | `<your mailbox password>` |
   | `FROM_NAME` | `<display name recipients see>` |
   | `IMAP_ENABLED` | `true` |
   | `IMAP_HOST` | `mail.romailer.de` |
   | `IMAP_PORT` | `993` |
   | `DATABASE_URL` | `<the Neon pooled string from Step 2>` |
   | `CRON_SECRET` | `<random 32-char string>` |
   | `NODE_ENV` | `production` |
   | `BATCH_SIZE` | `5` |
   | `SEND_DELAY_MS` | `800` |
   | `DAILY_SEND_LIMIT` | `400` |

   Branding is optional — the app defaults to Postwerk (`BRAND_NAME`,
   `BRAND_TAGLINE`, `APP_CREATOR`, `APP_CREATOR_URL`).

   > Env-var changes only take effect on the **next deploy** — redeploy after editing them.

5. Click **Deploy** → you get a URL like `https://em-app-xxxx.vercel.app`.

---

## Step 4 — Live smoke test 🔥

1. Open the URL → sign in with your `APP_PASSWORD`.
2. Top bar should show **Store: postgres** and **Tracking on**. If it says
   `file`, `DATABASE_URL` didn't take — re-check Step 3.
3. Import [samples/test-list.csv](samples/test-list.csv) (or add a recipient
   manually) and send a tiny campaign to an address you control.
4. Press **Check for bounces now** to force a tracking update (the automatic scan
   runs once a day on the free plan).

Done — the app is live. 🎉

---

## Known limits on the free Vercel plan

- **Bounce tracking auto-refreshes once per day** (Hobby cron limit). Use the
  **Check for bounces now** button for an on-demand update anytime.
- **Vercel Hobby is non-commercial** — fine for personal use; move to a paid plan
  or Railway for commercial use.
- Deliverability depends on your domain's SPF/DKIM/DMARC — keep those set up, send
  relevant business-to-business mail, and honour unsubscribes.

## If something breaks

| Symptom | Fix |
|---|---|
| Sign-in returns 503 | `APP_PASSWORD` missing or under 12 chars in Vercel env |
| Store shows `file`, data resets | `DATABASE_URL` not set / wrong |
| “SMTP rejected the login” | wrong `SMTP_USER` / `SMTP_PASS`, or try port `587` + `SMTP_SECURE=false` |
| Tracking never updates | `CRON_SECRET` unset, or just press *Check for bounces now* |
| Send seems to hang | lower `BATCH_SIZE` to 3, `SEND_DELAY_MS` to 600 |
