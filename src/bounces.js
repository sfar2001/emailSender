'use strict';

const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const { config } = require('./config');
const { getStore, STATUS } = require('./store');

/**
 * Delivery tracking without webhooks.
 *
 * Gmail and Outlook give no delivery callbacks, so the only honest signal
 * available is the bounce report the mail system sends back to the sender's own
 * inbox. This module logs into that mailbox over IMAP, finds delivery status
 * notifications, and matches each one to the recipient row that caused it.
 *
 * Matching is attempted in order of reliability:
 *   1. our X-Es-Id / Message-ID token, echoed inside the report
 *   2. the Final-Recipient address from the report, against recently sent mail
 *
 * A bounce is proof of failure. The absence of a bounce after a grace period is
 * strong (not absolute) evidence of success, which is why that state is stored
 * as `presumed_delivered` and labelled that way in the UI.
 */

const LAST_UID_KEY = 'imap:lastUid';
const LAST_SCAN_KEY = 'imap:lastScanAt';

/** Senders that mail systems use for delivery reports. */
const DAEMON_PATTERN =
  /(mailer-daemon|postmaster|mail-daemon|microsoftexchange|no-?reply@.*(google|outlook|hotmail))/i;

function looksLikeDeliveryReport(parsed, rawSource) {
  const from = (parsed.from && parsed.from.text) || '';
  if (DAEMON_PATTERN.test(from)) return true;
  const subject = parsed.subject || '';
  if (/(undeliverable|delivery (status notification|has failed|incomplete)|returned mail|failure notice|mail delivery failed|address not found)/i.test(subject)) {
    return true;
  }
  return /content-type:\s*(multipart\/report|message\/delivery-status)/i.test(rawSource);
}

/**
 * Pulls the useful fields out of a delivery status notification. DSNs are only
 * loosely standardised in practice, so this reads the machine-readable
 * per-recipient block when present and falls back to scraping the text.
 */
function parseDeliveryReport(rawSource) {
  const result = { esId: null, recipients: [], type: null, reason: null, statusCode: null };

  // Our own trace token, quoted back in the returned original headers.
  const esId = rawSource.match(/X-Es-Id:\s*(msg_[a-f0-9]+)/i) || rawSource.match(/\b(msg_[a-f0-9]{18})\b/);
  if (esId) result.esId = esId[1];

  for (const m of rawSource.matchAll(/^Final-Recipient:\s*rfc822;\s*<?([^\s>;]+)>?/gim)) {
    result.recipients.push(m[1].toLowerCase());
  }
  if (!result.recipients.length) {
    for (const m of rawSource.matchAll(/^Original-Recipient:\s*rfc822;\s*<?([^\s>;]+)>?/gim)) {
      result.recipients.push(m[1].toLowerCase());
    }
  }

  const status = rawSource.match(/^Status:\s*([245])\.(\d+)\.(\d+)/im);
  if (status) {
    result.statusCode = `${status[1]}.${status[2]}.${status[3]}`;
    result.type = status[1] === '5' ? 'permanent' : status[1] === '4' ? 'temporary' : 'ok';
  }

  const action = rawSource.match(/^Action:\s*(failed|delayed|delivered|relayed|expanded)/im);
  if (action) {
    const a = action[1].toLowerCase();
    if (a === 'failed') result.type = result.type === 'temporary' ? 'temporary' : 'permanent';
    else if (a === 'delayed') result.type = 'temporary';
    else if (a === 'delivered') result.type = 'ok';
  }

  const diagnostic = rawSource.match(/^Diagnostic-Code:\s*smtp;\s*([^\r\n]+(?:\r?\n[ \t]+[^\r\n]+)*)/im);
  if (diagnostic) {
    result.reason = diagnostic[1].replace(/\s+/g, ' ').trim().slice(0, 400);
  } else {
    // Gmail's human-readable variant when no Diagnostic-Code is present.
    const human = rawSource.match(/(Address not found|Message blocked|mailbox (is )?full|quota exceeded|does not exist|couldn't be found|blocked it|spam)/i);
    if (human) result.reason = human[0];
  }

  if (!result.type && result.recipients.length) result.type = 'permanent';
  return result;
}

/** Which addresses a report is really about, ignoring our own mailbox. */
function meaningfulRecipients(report) {
  const self = String(config.imap.user || config.smtp.user || '').toLowerCase();
  return report.recipients.filter((r) => r && r !== self);
}

async function markBounced(store, message, report, recipientAddress) {
  // A temporary failure is not a verdict — the mail system is still retrying.
  if (report.type === 'temporary') {
    await store.updateMessage(message.id, {
      bounce_type: 'temporary',
      bounce_reason: report.reason || `delayed (${report.statusCode || '4.x.x'})`,
    });
    return 'delayed';
  }
  if (report.type === 'ok') return 'ignored';

  await store.updateMessage(message.id, {
    status: STATUS.BOUNCED,
    bounce_type: 'permanent',
    bounce_reason: report.reason || `rejected (${report.statusCode || '5.x.x'}) for ${recipientAddress}`,
  });
  return 'bounced';
}

/**
 * Connects to IMAP, reads new mail since the last scan, and applies any bounce
 * reports found. Also promotes long-since-sent messages to presumed delivered.
 *
 * @returns {Promise<{scanned:number, bounced:number, delayed:number, presumed:number, error?:string}>}
 */
// Bounds so one scan cannot be turned into a resource sink by anyone who
// emails the (public) sending address a flood of, or very large, messages.
const MAX_MESSAGES_PER_SCAN = 300;
const MAX_MESSAGE_BYTES = 1_000_000;

// Shared in-flight guard: the background timer and any manual/cron /api/scan
// call go through here, so two scans never open connections at once.
let scanInProgress = false;

async function scanBounces() {
  const store = await getStore();
  const summary = { scanned: 0, bounced: 0, delayed: 0, presumed: 0, matched: 0, unmatched: 0 };

  if (scanInProgress) return { ...summary, skipped: 'a scan is already running' };
  scanInProgress = true;

  try {
    // Do this regardless of whether IMAP works, so status still progresses.
    summary.presumed = await store.promotePresumedDelivered(config.limits.deliveryGraceMs);

    if (!config.imap.enabled || !config.imap.user || !config.imap.pass) {
      return { ...summary, skipped: 'IMAP not configured' };
    }

    const client = new ImapFlow({
      host: config.imap.host,
      port: config.imap.port,
      secure: true,
      auth: { user: config.imap.user, pass: config.imap.pass },
      logger: false,
      emitLogs: false,
      // Without these a hung server would keep the scan (and its lock) open
      // indefinitely.
      connectionTimeout: 20_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
    });

    let lock = null;
    try {
      await client.connect();
      lock = await client.getMailboxLock('INBOX');

      const lastUid = Number(await store.getMeta(LAST_UID_KEY)) || 0;
      const lookbackFloor = new Date(Date.now() - config.imap.maxLookbackDays * 86_400_000);

      // On a first run, bound the search by date so we do not walk the whole
      // mailbox. Afterwards, UID ordering is exact and cheap.
      const range = lastUid > 0 ? `${lastUid + 1}:*` : null;
      const searchQuery = range ? { uid: range } : { since: lookbackFloor };

      let highestUid = lastUid;

      for await (const msg of client.fetch(searchQuery, { uid: true, size: true, source: true, envelope: true })) {
        if (msg.uid <= lastUid) continue; // "uid n:*" can return one stale row
        // Stop after a bounded number; the next scan resumes from highestUid.
        if (summary.scanned >= MAX_MESSAGES_PER_SCAN) {
          summary.capped = true;
          break;
        }
        highestUid = Math.max(highestUid, msg.uid);
        summary.scanned += 1;

        // Skip oversized mail without parsing it — a DSN is tiny; anything this
        // large is not a bounce report worth loading into memory.
        if (msg.size && msg.size > MAX_MESSAGE_BYTES) continue;

        const rawSource = msg.source ? msg.source.toString('utf8') : '';
        if (!rawSource || rawSource.length > MAX_MESSAGE_BYTES) continue;

      let parsed;
      try {
        parsed = await simpleParser(rawSource, { skipHtmlToText: true, skipImageLinks: true });
      } catch {
        continue;
      }
      if (!looksLikeDeliveryReport(parsed, rawSource)) continue;

      const report = parseDeliveryReport(rawSource);
      const addresses = meaningfulRecipients(report);

      // Path 1: exact token match.
      let message = report.esId ? await store.getMessagesByIds([report.esId]).then((r) => r[0] || null) : null;

      // Path 2: match the reported address against recently sent mail.
      if (!message && addresses.length) {
        const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
        for (const addr of addresses) {
          message = await store.findRecentSentToEmail(addr, since);
          if (message) break;
        }
      }

      if (!message) {
        summary.unmatched += 1;
        continue;
      }
      summary.matched += 1;

      const outcome = await markBounced(store, message, report, addresses[0] || message.email);
      if (outcome === 'bounced') summary.bounced += 1;
      else if (outcome === 'delayed') summary.delayed += 1;
    }

      if (highestUid > lastUid) await store.setMeta(LAST_UID_KEY, highestUid);
      await store.setMeta(LAST_SCAN_KEY, new Date().toISOString());
      return summary;
    } catch (err) {
      const message = /AUTHENTICATIONFAILED|Invalid credentials/i.test(String(err.message))
        ? 'IMAP login failed. Use the same 16-character Google App Password, and make sure IMAP is enabled in Gmail settings.'
        : String(err.message).slice(0, 300);
      console.error('[bounces] scan failed:', message);
      return { ...summary, error: message };
    } finally {
      if (lock) lock.release();
      try {
        await client.logout();
      } catch {
        /* connection already gone */
      }
    }
  } finally {
    scanInProgress = false;
  }
}

/** Background timer for hosts that keep a process alive. */
function startBounceScanner() {
  if (!config.imap.enabled) {
    console.log('[bounces] tracking disabled (IMAP_ENABLED=false)');
    return () => {};
  }
  if (config.isServerless) {
    console.log('[bounces] serverless host — use the /api/scan cron endpoint instead of a timer');
    return () => {};
  }

  let running = false;
  const tick = async () => {
    if (running) return; // never overlap scans
    running = true;
    try {
      const r = await scanBounces();
      if (r.bounced || r.delayed || r.presumed) {
        console.log(
          `[bounces] scanned ${r.scanned} · bounced ${r.bounced} · delayed ${r.delayed} · presumed delivered ${r.presumed}`
        );
      }
    } finally {
      running = false;
    }
  };

  // First pass shortly after boot, then on the configured interval.
  const kickoff = setTimeout(tick, 10_000);
  const interval = setInterval(tick, Math.max(30_000, config.imap.scanIntervalMs));
  console.log(`[bounces] scanner every ${Math.round(config.imap.scanIntervalMs / 1000)}s`);

  return () => {
    clearTimeout(kickoff);
    clearInterval(interval);
  };
}

module.exports = { scanBounces, startBounceScanner, parseDeliveryReport, LAST_SCAN_KEY };
