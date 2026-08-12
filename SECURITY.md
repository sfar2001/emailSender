# Security & anti-abuse

What protects this app on a public host, what the limits are, and the residual
risks you should know about. A 5-dimension audit (auth, injection, abuse/spam,
DoS, deployment) drove this list; every item below was verified against the code
and, where testable, against a running server.

## Access control

- **One shared password**, sent in the `x-app-password` header, compared in
  constant time (SHA-256 + `timingSafeEqual`). It is never stored server-side in
  plaintext beyond the env var.
- **Brute-force lockout.** 8 failed attempts from one IP → that IP is locked out
  for 15 minutes (HTTP 429). Applies to `/login`, every authenticated endpoint,
  and the password path of `/scan`. Every failure also incurs a 400 ms delay.
- **Strong-password enforcement.** `APP_PASSWORD` must be ≥ 12 characters and not
  the placeholder default. A weaker one makes the app refuse *every* login with
  503 rather than pretend to be protected. Use a long random string.
- **No information leak before login.** `/api/bootstrap` (the only pre-auth
  config endpoint) strips anything mentioning the password, so an anonymous
  caller cannot learn even a property of it. Full config detail stays behind
  `/status`.

## Request safety

- **Rate limiting.** A per-IP volume cap (300 requests/minute) sits in front of
  the whole API, ahead of body parsing, so floods are rejected cheaply.
- **Right-sized bodies.** 64 KB limit on every endpoint except campaign creation,
  which gets 4 MB (aligned with serverless platform caps). Oversized requests are
  rejected with 413 before allocation — the earlier 8 MB-parsed-before-auth
  amplification is closed.
- **No stack/error leakage.** In production (`NODE_ENV=production`) the 500
  handler returns a generic message; verbose text is dev-only. Body-parser
  failures return precise 413/400, not 500.
- **Security headers** on every response: `Content-Security-Policy` (strict —
  `script-src 'self'`, no third-party origins), `Strict-Transport-Security`,
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`.
- **No CORS.** The API is same-origin only; a random website cannot call it.
- **SheetJS is vendored** under `public/vendor/`, not loaded from a CDN, so there
  is no third-party script to be compromised and no SRI to maintain.

## Injection

- **SQL:** every Postgres query is parameterised; no string-built SQL, no dynamic
  identifiers.
- **Email headers:** subjects are stripped of CR/LF before sending; nodemailer
  encodes headers, so header injection via name/subject is not possible.
- **XSS:** every value rendered into the DOM is HTML-escaped, and the message
  preview runs in a `sandbox=""` iframe that cannot execute scripts. The CSP is
  defense-in-depth on top.
- **CSV formula injection:** exported cells beginning with `= + - @` (or tab/CR)
  are prefixed with an apostrophe, so a malicious name/client/bounce-reason
  cannot execute as a formula when the CSV is opened in Excel/Sheets.

## Anti-spam / anti-abuse

The tool can send mail as you, so abuse control matters even behind the password:

- **Daily send ceiling** (`DAILY_SEND_LIMIT`, default 400) over a rolling 24-hour
  window, enforced per message.
- **Concurrency-safe quota.** All sending is serialised through a process-wide
  mutex and the live count is re-read before each message, so parallel requests
  cannot race past the limit (the previous check-then-send bypass is closed).
- **Throttling** (`SEND_DELAY_MS`, default 1200 ms) between messages to stay
  under the mail provider's rate limiter.
- **Suppression list.** Any address that previously hard-bounced is dropped
  automatically from new campaigns (`reason: previously bounced (suppressed)`),
  protecting your sender reputation.
- **`List-Unsubscribe`** (mailto) header on every message, plus
  `Auto-Submitted: auto-generated` to avoid out-of-office loops.
- **Per-recipient isolation:** one separate message each — never CC/BCC — so
  recipients never see each other.

## Resource limits (DoS)

- IMAP bounce scans: explicit connection/socket timeouts, a cap of 300 messages
  per scan, oversized messages (> 1 MB) skipped without parsing, and a shared
  in-flight lock so the timer and a manual `/scan` cannot run at once.
- Template and per-recipient bodies are length-capped before storage.
- The file store coalesces disk writes during a send batch instead of rewriting
  the whole JSON per message.
- The paste box guards its address regex (length cap + `@` pre-filter) so a giant
  pasted line cannot freeze the tab.

## Residual risks — know these before you rely on it

1. **Rate limiting is per-instance and in-memory.** On a single always-on server
   (Railway/Render/VPS) it is a real global ceiling. On **multi-instance or
   serverless (Vercel)** each instance keeps its own counters, so a distributed
   attacker gets a larger budget — still a heavy slowdown, not an absolute cap. A
   shared store (Redis) or a DB-level atomic quota reservation would be needed for
   a hard global limit. For a single-password personal tool this is proportionate.
2. **The daily limit's hard ceiling is your mail provider's own quota**
   (~500/day on consumer Gmail). The app's limit is a softer floor beneath that.
3. **No one-click HTTPS unsubscribe.** The `List-Unsubscribe` header uses
   `mailto:`. A true RFC 8058 one-click unsubscribe needs a public HTTPS endpoint
   this app does not yet host. Fine for small/known lists; add it before large
   cold sends.
4. **Compliance is the operator's responsibility.** Sending consent, GDPR lawful
   basis, and honouring opt-outs sit with whoever runs the deployment.
5. **The password is held in the browser** (`sessionStorage`) to survive reloads.
   With the strict CSP, escaped output, and sandboxed preview there is no known
   script-injection path to read it, but it is not an HttpOnly cookie. Log out
   (the Lock button) on shared machines.

## Deployment checklist

- [ ] `APP_PASSWORD` is a long random string (≥ 12 chars).
- [ ] Set `NODE_ENV=production`.
- [ ] Serve over HTTPS (Railway/Vercel/Render terminate TLS for you).
- [ ] On Vercel: set `DATABASE_URL` (Postgres) **and** `CRON_SECRET`, or bounce
      tracking silently never runs.
- [ ] On Railway: set `DATABASE_URL` or attach a volume at `DATA_DIR`, or data is
      wiped on redeploy.
- [ ] Use a domain + real provider (Resend/SES) instead of a personal Gmail for
      anything beyond personal testing.
