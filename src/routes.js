'use strict';

const express = require('express');
const crypto = require('crypto');
const { config, validate, authBlocked } = require('./config');
const { getStore, STATUS, tallyStatuses } = require('./store');
const { sendOne, verifyConnection, describeSmtpError, isPermanentFailure } = require('./mailer');
const { scanBounces, LAST_SCAN_KEY } = require('./bounces');
const { unknownTokens, resolveContent, PLACEHOLDERS } = require('./template');
const { createAuthGuard } = require('./ratelimit');
const { findCompanies, categoryList } = require('./finder');

/**
 * HTTP API. The browser never sees SMTP credentials — it posts recipients and
 * a template here, and this process does the sending.
 */

// Per-IP failed-attempt lockout shared across every password check (login,
// requireAuth, /scan) so the single shared secret cannot be guessed online.
const authGuard = createAuthGuard({ maxFailures: 8, lockoutMs: 15 * 60 * 1000 });

// Pragmatic address check: rejects the mistakes that actually appear in
// spreadsheets (spaces, missing @, double dots, trailing punctuation) without
// pretending to implement RFC 5322.
const EMAIL_RE = /^[^\s@,;:<>()[\]\\"]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

function isValidEmail(value) {
  const v = String(value || '').trim();
  return v.length <= 254 && EMAIL_RE.test(v) && !v.includes('..');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Global send mutex: chains every send batch so only one runs at a time,
// process-wide. Closes the concurrent-quota-bypass hole. On multi-instance
// hosts this serialises per instance only — a DB-level atomic reservation would
// be needed for a hard cross-instance ceiling (documented in SECURITY.md).
let sendChain = Promise.resolve();
function runSendExclusive(fn) {
  const run = sendChain.then(fn, fn);
  sendChain = run.then(
    () => {},
    () => {}
  );
  return run;
}

/** Constant-time compare of two strings via their SHA-256 digests. */
function constantTimeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Constant-time password comparison so the endpoint leaks no timing signal. */
function passwordMatches(supplied) {
  if (!config.appPassword || typeof supplied !== 'string' || !supplied) return false;
  return constantTimeEqual(supplied, config.appPassword);
}

/**
 * Shared gate for every password-protected path. Returns a response and false
 * when the caller should be rejected (misconfig, lockout, or wrong password),
 * or true when authenticated. Failures are throttled and delayed.
 */
async function passAuth(req, res) {
  if (authBlocked()) {
    res.status(503).json({ error: 'Server is not configured with a strong APP_PASSWORD yet.' });
    return false;
  }
  const retry = authGuard.blocked(req);
  if (retry) {
    res.setHeader('Retry-After', String(retry));
    res.status(429).json({ error: `Too many failed attempts. Try again in ${retry}s.` });
    return false;
  }
  const supplied = req.get('x-app-password') || (req.body && req.body.password) || '';
  if (!passwordMatches(supplied)) {
    authGuard.fail(req);
    await sleep(400); // blunt online guessing without a visible lockout
    res.status(401).json({ error: 'Wrong or missing password.' });
    return false;
  }
  authGuard.succeed(req);
  return true;
}

async function requireAuth(req, res, next) {
  if (await passAuth(req, res)) next();
}

/** Rolling 24h window — matches how mail providers actually meter quota. */
function quotaWindowStart() {
  return new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
}

/**
 * @param {'template'|'individual'} mode  In individual mode each recipient must
 *   carry its own non-empty subject and body; in template mode any per-recipient
 *   content is dropped so it cannot leak into a campaign that is not using it.
 */
function normaliseRecipients(input, mode = 'template') {
  if (!Array.isArray(input)) return { error: 'recipients must be an array' };
  if (!input.length) return { error: 'No recipients supplied.' };
  if (input.length > config.limits.maxRecipientsPerCampaign) {
    return { error: `Too many recipients (max ${config.limits.maxRecipientsPerCampaign}).` };
  }

  const seen = new Set();
  const clean = [];
  const rejected = [];

  for (const raw of input) {
    const email = String((raw && raw.email) || '').trim();
    if (!isValidEmail(email)) {
      rejected.push({ email, reason: 'invalid address' });
      continue;
    }
    const key = email.toLowerCase();
    if (seen.has(key)) {
      rejected.push({ email, reason: 'duplicate' });
      continue;
    }

    const entry = {
      email,
      name: String((raw && raw.name) || '').trim().slice(0, 200),
      client: String((raw && raw.client) || '').trim().slice(0, 200),
    };

    if (mode === 'individual') {
      const subject = String((raw && raw.subject) || '').trim();
      const body = String((raw && raw.body) || '').trim();
      if (!subject || !body) {
        // Silently sending a blank email is far worse than refusing the row.
        rejected.push({ email, reason: !subject ? 'no subject written' : 'no message written' });
        continue;
      }
      entry.subject = subject.slice(0, 2000);
      entry.body = body.slice(0, 200_000);
      entry.isHtml = Boolean(raw && raw.isHtml);
    }

    seen.add(key);
    clean.push(entry);
  }

  if (!clean.length) return { error: 'No valid recipients after validation.', rejected };
  return { recipients: clean, rejected };
}

function buildRouter() {
  const router = express.Router();

  /* --- open endpoints ---------------------------------------------------- */

  router.get('/health', (req, res) => {
    res.json({ ok: true, uptimeSeconds: Math.round(process.uptime()) });
  });

  // Enough for the login screen to render honestly, without leaking secrets.
  // Anything referencing the password is stripped — an unauthenticated caller
  // must not learn even a property of it (e.g. that it is short). The full
  // list stays behind /status.
  router.get('/bootstrap', (req, res) => {
    const { errors, warnings } = validate();
    const safe = (arr) => arr.filter((m) => !/password/i.test(m));
    res.json({
      configured: errors.length === 0,
      errors: safe(errors),
      warnings: safe(warnings),
      placeholders: PLACEHOLDERS,
      brand: config.brand,
    });
  });

  router.post('/login', async (req, res) => {
    if (await passAuth(req, res)) res.json({ ok: true });
  });

  /* --- authenticated ----------------------------------------------------- */

  router.get('/status', requireAuth, async (req, res, next) => {
    try {
      const store = await getStore();
      const usedInWindow = await store.countSentSince(quotaWindowStart());
      const { errors, warnings } = validate();
      const smtp = req.query.probe === '1' ? await verifyConnection() : { ok: null };

      res.json({
        from: {
          name: config.from.name,
          email: config.from.email || config.smtp.user,
          replyTo: config.from.replyTo || null,
        },
        smtp: { host: config.smtp.host, port: config.smtp.port, reachable: smtp.ok, error: smtp.error || null },
        tracking: {
          enabled: config.imap.enabled && Boolean(config.imap.user && config.imap.pass),
          graceMinutes: Math.round(config.limits.deliveryGraceMs / 60000),
          lastScanAt: await store.getMeta(LAST_SCAN_KEY),
        },
        limits: {
          dailySendLimit: config.limits.dailySendLimit,
          usedInWindow,
          remaining: Math.max(0, config.limits.dailySendLimit - usedInWindow),
          batchSize: config.limits.batchSize,
          sendDelayMs: config.limits.sendDelayMs,
        },
        storage: { driver: store.driver },
        config: { errors, warnings },
        placeholders: PLACEHOLDERS,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * Step 1 of sending: validate and persist the campaign with every recipient
   * queued. Nothing is sent yet. Splitting create from send is what lets the
   * browser drive the batches and keeps each request short enough for
   * serverless timeouts.
   */
  router.post('/campaigns', requireAuth, async (req, res, next) => {
    try {
      const { subject, body, isHtml } = req.body || {};
      const mode = (req.body || {}).mode === 'individual' ? 'individual' : 'template';

      // In template mode the campaign holds the one message everybody gets, so
      // it must be present. In individual mode it is only a fallback label.
      if (mode === 'template') {
        if (!subject || !String(subject).trim()) return res.status(400).json({ error: 'Subject is required.' });
        if (!body || !String(body).trim()) return res.status(400).json({ error: 'Message body is required.' });
      }

      const parsed = normaliseRecipients((req.body || {}).recipients, mode);
      if (parsed.error) return res.status(400).json({ error: parsed.error, rejected: parsed.rejected });

      const store = await getStore();
      const rejected = parsed.rejected || [];

      // Suppression: never re-send to an address that previously hard-bounced.
      // Protects the sending reputation and respects that a dead/complaining
      // address should stay dead even when pasted into a fresh campaign.
      const suppressed = await store.getSuppressedEmails();
      const recipients = [];
      for (const r of parsed.recipients) {
        if (suppressed.has(r.email.toLowerCase())) {
          rejected.push({ email: r.email, reason: 'previously bounced (suppressed)' });
        } else {
          recipients.push(r);
        }
      }
      if (!recipients.length) {
        return res.status(400).json({ error: 'No sendable recipients after suppression.', rejected });
      }

      const usedInWindow = await store.countSentSince(quotaWindowStart());
      const remaining = config.limits.dailySendLimit - usedInWindow;
      if (recipients.length > remaining) {
        return res.status(429).json({
          error:
            `Daily limit would be exceeded: ${recipients.length} recipients requested but only ` +
            `${Math.max(0, remaining)} sends left in the current 24h window ` +
            `(limit ${config.limits.dailySendLimit}). Send fewer, or raise DAILY_SEND_LIMIT if your ` +
            'provider allows it.',
          remaining: Math.max(0, remaining),
        });
      }

      const { campaign, messages } = await store.createCampaign({
        // In individual mode this is only a label for the history list. Capped
        // the same way individual-mode content is, so storage cannot balloon.
        subject: String(subject || `${recipients.length} individual messages`).slice(0, 2000),
        body: String(body || '(each recipient has their own message)').slice(0, 200_000),
        isHtml: Boolean(isHtml),
        fromName: config.from.name,
        recipients,
        mode,
      });

      // Scan whatever text will actually be rendered for unfillable placeholders.
      const scanned =
        mode === 'individual'
          ? recipients.map((r) => `${r.subject}\n${r.body}`).join('\n')
          : `${subject}\n${body}`;

      res.status(201).json({
        campaignId: campaign.id,
        mode,
        batchSize: config.limits.batchSize,
        warnings: unknownTokens(scanned).map((t) => `Unknown placeholder {{${t}}} will be sent as-is.`),
        rejected,
        messages: messages.map((m) => ({ id: m.id, email: m.email, name: m.name, client: m.client, status: m.status })),
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * Step 2: send one batch. Called repeatedly by the browser until every
   * message id is done, which gives a live progress bar for free and keeps any
   * single request well inside a serverless time limit.
   */
  router.post('/campaigns/:id/send', requireAuth, async (req, res, next) => {
    try {
      const store = await getStore();
      const campaign = await store.getCampaign(req.params.id);
      if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });

      const ids = Array.isArray((req.body || {}).messageIds) ? req.body.messageIds : [];
      if (!ids.length) return res.status(400).json({ error: 'messageIds is required.' });
      if (ids.length > 100) return res.status(400).json({ error: 'Batch too large (max 100).' });

      const messages = (await store.getMessagesByIds(ids)).filter((m) => m.campaign_id === campaign.id);
      if (!messages.length) return res.status(400).json({ error: 'No matching queued messages.' });

      // Serialise all sending. Two send requests must never run concurrently:
      // the quota is a read-then-write, so parallel batches would each see a
      // stale count and blow past the daily limit. The SMTP pool is already
      // maxConnections:1, so serialising costs no real throughput.
      const outcome = await runSendExclusive(async () => {
        const results = [];

        for (const [index, message] of messages.entries()) {
          // Re-sending an already-sent row would duplicate mail on a retry, and
          // re-attempting a permanently rejected address only damages the
          // sending reputation. Temporary failures are worth another try.
          const retryable =
            message.status === STATUS.QUEUED ||
            (message.status === STATUS.FAILED && message.bounce_type !== 'permanent');
          if (!retryable) {
            results.push({
              id: message.id,
              email: message.email,
              status: message.status,
              skipped: message.status === STATUS.FAILED ? 'permanently rejected' : 'already processed',
            });
            continue;
          }

          // Re-read the true count each time rather than trusting a local
          // counter, so sends from other campaigns during this batch also
          // count against the ceiling.
          const usedNow = await store.countSentSince(quotaWindowStart());
          if (usedNow >= config.limits.dailySendLimit) {
            await store.updateMessage(message.id, {
              status: STATUS.SKIPPED,
              error: 'Daily sending limit reached.',
            });
            results.push({ id: message.id, email: message.email, status: STATUS.SKIPPED, error: 'Daily limit reached' });
            continue;
          }

          // Intermediate status: no need to fsync it on the file store — the
          // final status write below persists it. Cuts disk writes per send in half.
          await store.updateMessage(message.id, { status: STATUS.SENDING }, { defer: true });
          try {
            // Individual mode reads the message's own content; template mode
            // falls back to the campaign's. Same call either way.
            const content = resolveContent(campaign, message);
            const info = await sendOne({
              dbMessageId: message.id,
              recipient: { email: message.email, name: message.name, client: message.client },
              subject: content.subject,
              body: content.body,
              isHtml: content.isHtml,
            });
            const updated = await store.updateMessage(message.id, {
              status: STATUS.SENT,
              provider_message_id: info.messageId,
              sent_at: new Date().toISOString(),
              error: null,
            });
            results.push({
              id: message.id,
              email: message.email,
              status: STATUS.SENT,
              sentAt: updated ? updated.sent_at : null,
            });
          } catch (err) {
            const friendly = describeSmtpError(err);
            await store.updateMessage(message.id, {
              status: STATUS.FAILED,
              error: friendly,
              bounce_type: isPermanentFailure(err) ? 'permanent' : 'temporary',
            });
            results.push({ id: message.id, email: message.email, status: STATUS.FAILED, error: friendly });
          }

          // Throttle between messages, but never after the last one — that delay
          // would only push the response out.
          if (config.limits.sendDelayMs > 0 && index < messages.length - 1) {
            await sleep(config.limits.sendDelayMs);
          }
        }

        await store.commit(); // flush any deferred writes still pending
        return results;
      });

      // Auto-save everyone we actually sent to as a contact (bumping their send
      // count), so the leads list stays current even for imported/manual lists.
      try {
        const sent = outcome
          .filter((r) => r.status === STATUS.SENT)
          .map((r) => {
            const m = messages.find((x) => x.id === r.id) || {};
            return { email: m.email, name: m.name, client: m.client };
          })
          .filter((c) => c.email);
        if (sent.length) await store.upsertContacts(sent, { sent: true });
      } catch (e) {
        console.error('[contacts] auto-save after send failed:', e.message);
      }

      const fresh = await store.getCampaign(campaign.id);
      const usedInWindow = await store.countSentSince(quotaWindowStart());
      res.json({
        results: outcome,
        counts: tallyStatuses(fresh.messages),
        quota: {
          usedInWindow,
          remaining: Math.max(0, config.limits.dailySendLimit - usedInWindow),
        },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/campaigns', requireAuth, async (req, res, next) => {
    try {
      const store = await getStore();
      const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
      res.json({ campaigns: await store.listCampaigns(limit) });
    } catch (err) {
      next(err);
    }
  });

  router.get('/campaigns/:id', requireAuth, async (req, res, next) => {
    try {
      const store = await getStore();
      const campaign = await store.getCampaign(req.params.id);
      if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
      res.json({
        id: campaign.id,
        createdAt: campaign.created_at,
        subject: campaign.subject,
        mode: campaign.mode || 'template',
        total: campaign.total,
        counts: tallyStatuses(campaign.messages),
        messages: campaign.messages.map((m) => ({
          id: m.id,
          email: m.email,
          name: m.name,
          client: m.client,
          // What this person actually received, resolved per mode.
          subject: resolveContent(campaign, m).subject,
          status: m.status,
          sentAt: m.sent_at,
          error: m.error,
          bounceType: m.bounce_type,
          bounceReason: m.bounce_reason,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * Triggers a bounce scan. Authenticated by the UI password, or by
   * CRON_SECRET so a scheduled job can call it on serverless hosts.
   *
   * Exposed on both verbs: the UI posts it, while platform cron schedulers
   * (Vercel, cron-job.org, GitHub Actions) issue a GET with a bearer token.
   */
  async function scanHandler(req, res, next) {
    // Cron auth is header-only and constant-time. The old ?secret= query form
    // is gone — query strings get written verbatim to platform access logs.
    const cronSecret = process.env.CRON_SECRET;
    const authHeader = req.get('authorization') || '';
    const authorisedByCron =
      Boolean(cronSecret) &&
      authHeader.startsWith('Bearer ') &&
      constantTimeEqual(authHeader.slice(7), cronSecret);

    if (!authorisedByCron) {
      // Fall back to the UI password, on the same throttle as everything else.
      if (!(await passAuth(req, res))) return;
    }
    try {
      res.json(await scanBounces());
    } catch (err) {
      next(err);
    }
  }

  router.post('/scan', scanHandler);
  router.get('/scan', scanHandler);

  router.post('/verify-smtp', requireAuth, async (req, res) => {
    res.json(await verifyConnection());
  });

  /**
   * Company finder. Resolves a location + business type into a reviewable list
   * of real businesses from OpenStreetMap (open data, no scraping). Results are
   * only ever returned for the operator to vet and add manually — this endpoint
   * never sends anything.
   */
  router.get('/find-companies/categories', requireAuth, (req, res) => {
    res.json({ categories: categoryList() });
  });

  router.post('/find-companies', requireAuth, async (req, res, next) => {
    try {
      const { location, category, emailOnly, part } = req.body || {};
      if (!location || !String(location).trim()) {
        return res.status(400).json({ error: 'A location is required (e.g. "Tunis, Tunisia").' });
      }
      const result = await findCompanies({
        location: String(location).slice(0, 200),
        category: String(category || 'clinic'),
        emailOnly: Boolean(emailOnly),
        part: Number(part) || 0,
      });
      res.json(result);
    } catch (err) {
      if (err.userMessage) return res.status(err.status || 502).json({ error: err.userMessage });
      next(err);
    }
  });

  /**
   * Save contacts (leads) to the database — name, email, client, category,
   * location. Called when finder results are added to recipients, so they
   * persist and are skipped in future searches even before anything is sent.
   */
  router.post('/contacts', requireAuth, async (req, res, next) => {
    try {
      const input = Array.isArray((req.body || {}).contacts) ? req.body.contacts : [];
      if (!input.length) return res.status(400).json({ error: 'No contacts supplied.' });
      if (input.length > config.limits.maxRecipientsPerCampaign) {
        return res.status(400).json({ error: 'Too many contacts in one request.' });
      }
      const clean = [];
      for (const c of input) {
        const email = String((c && c.email) || '').trim();
        if (!isValidEmail(email)) continue;
        clean.push({
          email,
          name: String((c && c.name) || '').trim(),
          client: String((c && c.client) || '').trim(),
          category: String((c && c.category) || '').trim(),
          location: String((c && c.location) || '').trim(),
        });
      }
      if (!clean.length) return res.status(400).json({ error: 'No valid contacts to save.' });
      const store = await getStore();
      const r = await store.upsertContacts(clean);
      res.json({ saved: clean.length, added: r.added });
    } catch (err) {
      next(err);
    }
  });

  /** All saved contacts with their send counts (the "who have I mailed" table). */
  router.get('/contacts', requireAuth, async (req, res, next) => {
    try {
      const store = await getStore();
      const limit = Math.min(Math.max(Number((req.query || {}).limit) || 500, 1), 2000);
      res.json({ contacts: await store.listContacts(limit) });
    } catch (err) {
      next(err);
    }
  });

  /**
   * History for one address: the saved contact plus every past send to it, so
   * you can look an address up, see what it received, and re-add it to send again.
   */
  router.get('/contact-history', requireAuth, async (req, res, next) => {
    try {
      const email = String((req.query || {}).email || '').trim();
      if (!isValidEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
      const store = await getStore();
      const result = await store.getContactHistory(email);
      res.json({ email, ...result });
    } catch (err) {
      next(err);
    }
  });

  /**
   * The saved email signature, stored once in the database (meta table) so it
   * persists across devices and browser clears — no need to re-edit it.
   */
  router.get('/signature', requireAuth, async (req, res, next) => {
    try {
      const store = await getStore();
      res.json({ signature: (await store.getMeta('signature')) || '' });
    } catch (err) {
      next(err);
    }
  });

  router.put('/signature', requireAuth, async (req, res, next) => {
    try {
      const signature = String((req.body || {}).signature || '').slice(0, 20000);
      const store = await getStore();
      await store.setMeta('signature', signature);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { buildRouter, isValidEmail, normaliseRecipients };
