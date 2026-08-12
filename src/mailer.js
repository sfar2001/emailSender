'use strict';

const nodemailer = require('nodemailer');
const { config } = require('./config');
const { buildMessage } = require('./template');

/**
 * SMTP sending. One separate message per recipient — never CC/BCC — so no
 * recipient can see any other recipient, which is the whole point of the
 * "send to everyone at once, but individually" requirement.
 */

let transporter = null;

function getTransporter() {
  if (transporter) return transporter;
  transporter = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure, // false for 587 (STARTTLS), true for 465
    requireTLS: config.smtp.requireTls,
    auth: { user: config.smtp.user, pass: config.smtp.pass },
    // A single reused connection is both faster than reconnecting per message
    // and much friendlier to Gmail's abuse heuristics.
    pool: true,
    maxConnections: 1,
    maxMessages: 50,
    connectionTimeout: 20_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  return transporter;
}

/** Checks host/port/credentials without sending anything. */
async function verifyConnection() {
  try {
    await getTransporter().verify();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeSmtpError(err) };
  }
}

/**
 * Turns nodemailer/SMTP failures into something a non-developer can act on.
 * The raw errors are cryptic and the fixes are nearly always the same three.
 */
function describeSmtpError(err) {
  const raw = String(err && (err.response || err.message) ? err.response || err.message : err);
  const code = err && err.code;

  if (code === 'EAUTH' || /535|534|Username and Password not accepted/i.test(raw)) {
    return (
      'SMTP rejected the login. For Gmail you must enable 2-Step Verification and use a ' +
      '16-character App Password as SMTP_PASS — your normal account password will always ' +
      `be refused. (server said: ${raw.slice(0, 200)})`
    );
  }
  if (code === 'ECONNECTION' || code === 'ETIMEDOUT' || code === 'ESOCKET') {
    return `Could not reach ${config.smtp.host}:${config.smtp.port}. Check host, port and that outbound SMTP is not blocked. (${raw.slice(0, 160)})`;
  }
  if (/421|4\.7\.0|Try again later|rate/i.test(raw)) {
    return `The mail server is throttling this account — slow down or wait. (${raw.slice(0, 200)})`;
  }
  if (/550|5\.1\.1|does not exist|no such user/i.test(raw)) {
    return `The recipient address was rejected as non-existent. (${raw.slice(0, 200)})`;
  }
  if (/5\.4\.5|Daily user sending (quota|limit) exceeded/i.test(raw)) {
    return 'Google has hit this account\'s daily sending quota. Wait ~24h before sending more.';
  }
  return raw.slice(0, 400);
}

/**
 * True when a failure means "this address is bad" rather than "try again".
 * Only permanent 5.x.x failures should stop a recipient from being retried.
 */
function isPermanentFailure(err) {
  const code = err && err.responseCode;
  if (typeof code === 'number') return code >= 500 && code < 600;
  return false;
}

function fromHeader() {
  const address = config.from.email || config.smtp.user;
  return config.from.name ? { name: config.from.name, address } : address;
}

/**
 * Message-ID we control, so a bounce report can be traced back to the exact
 * recipient row. Gmail sometimes rewrites this header, which is why the same
 * token is also written to X-Es-Id and why the bounce scanner can fall back to
 * matching on the recipient address.
 */
function messageIdFor(dbMessageId) {
  const domain = (config.from.email || config.smtp.user || 'localhost').split('@')[1] || 'localhost';
  return `<${dbMessageId}@${domain}>`;
}

/**
 * Sends one personalised email.
 * @returns {{messageId: string, accepted: string[], response: string}}
 */
async function sendOne({ dbMessageId, recipient, subject, body, isHtml }) {
  const built = buildMessage({ subject, body, isHtml }, recipient);
  const mail = {
    from: fromHeader(),
    to: recipient.name ? { name: recipient.name, address: recipient.email } : recipient.email,
    subject: built.subject,
    text: built.text,
    html: built.html,
    messageId: messageIdFor(dbMessageId),
    headers: {
      // Our own trace token, echoed back inside bounce reports.
      'X-Es-Id': dbMessageId,
      // Tells well-behaved auto-responders not to reply to a no-reply blast,
      // and keeps out-of-office loops from filling the mailbox.
      'Auto-Submitted': 'auto-generated',
      'X-Auto-Response-Suppress': 'All',
    },
  };

  // List-Unsubscribe via mailto is honoured by Gmail/Yahoo bulk-sender rules
  // and lets recipients opt out. (A true one-click https unsubscribe needs a
  // public endpoint this app does not host yet — see SECURITY.md.)
  const unsubTo = config.from.replyTo || config.from.email || config.smtp.user;
  if (unsubTo) {
    mail.headers['List-Unsubscribe'] = `<mailto:${unsubTo}?subject=unsubscribe>`;
  }

  if (config.from.replyTo) mail.replyTo = config.from.replyTo;

  const info = await getTransporter().sendMail(mail);
  return {
    messageId: info.messageId || mail.messageId,
    accepted: info.accepted || [],
    rejected: info.rejected || [],
    response: info.response || '',
  };
}

function closeTransport() {
  if (transporter) {
    transporter.close();
    transporter = null;
  }
}

module.exports = {
  sendOne,
  verifyConnection,
  describeSmtpError,
  isPermanentFailure,
  closeTransport,
  fromHeader,
};
