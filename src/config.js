'use strict';

/**
 * Central place where every environment variable is read, validated and given
 * a sane default. Nothing else in the app should touch process.env directly,
 * so a misconfiguration shows up here as one clear error instead of as a
 * mysterious failure three modules deep.
 */

function str(name, fallback = '') {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : String(v).trim();
}

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) {
    throw new Error(`Environment variable ${name} must be a number, got "${raw}"`);
  }
  return n;
}

function bool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

const smtpUser = str('SMTP_USER');
const smtpPass = str('SMTP_PASS');

const config = {
  // Not 3000: too many other dev servers want it. server.js also walks upward
  // if this one is taken rather than crashing on EADDRINUSE.
  port: int('PORT', 8899),
  appPassword: str('APP_PASSWORD'),

  smtp: {
    host: str('SMTP_HOST', 'smtp.gmail.com'),
    port: int('SMTP_PORT', 587),
    secure: bool('SMTP_SECURE', false),
    // On port 587 the connection starts in plain text and must be upgraded, so
    // TLS is demanded by default. Only an internal relay with no TLS at all
    // has any business turning this off.
    requireTls: bool('SMTP_REQUIRE_TLS', !bool('SMTP_SECURE', false)),
    user: smtpUser,
    pass: smtpPass,
  },

  from: {
    // Gmail rewrites the envelope address to the authenticated account, so the
    // display name is the only part we can really choose.
    name: str('FROM_NAME', 'Notifications (no reply)'),
    email: str('FROM_EMAIL', smtpUser),
    replyTo: str('REPLY_TO', ''),
  },

  // Product identity shown in the UI. White-label-able so any company can put
  // its own name on it, while the creator credit stays.
  brand: {
    name: str('BRAND_NAME', 'Postwerk'),
    tagline: str('BRAND_TAGLINE', 'Personalised bulk email, tracked to the letter.'),
    creator: str('APP_CREATOR', 'Adam Sfar'),
    creatorUrl: str('APP_CREATOR_URL', 'https://portfoliosfar.netlify.app/'),
  },

  imap: {
    enabled: bool('IMAP_ENABLED', true),
    host: str('IMAP_HOST', 'imap.gmail.com'),
    port: int('IMAP_PORT', 993),
    user: str('IMAP_USER', smtpUser),
    pass: str('IMAP_PASS', smtpPass),
    scanIntervalMs: int('BOUNCE_SCAN_INTERVAL_MS', 120_000),
    // Never look further back than this on a cold start, so the first scan
    // does not chew through years of inbox history.
    maxLookbackDays: int('IMAP_MAX_LOOKBACK_DAYS', 3),
  },

  limits: {
    dailySendLimit: int('DAILY_SEND_LIMIT', 400),
    sendDelayMs: int('SEND_DELAY_MS', 1200),
    batchSize: int('BATCH_SIZE', 10),
    deliveryGraceMs: int('DELIVERY_GRACE_MINUTES', 15) * 60_000,
    maxRecipientsPerCampaign: int('MAX_RECIPIENTS_PER_CAMPAIGN', 5000),
  },

  storage: {
    databaseUrl: str('DATABASE_URL'),
    dataDir: str('DATA_DIR', './data'),
  },

  // Vercel / Netlify style hosts have a read-only filesystem and no
  // long-running process, which changes two decisions: no JSON file store and
  // no background timer (a cron endpoint is used instead).
  isServerless: Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME),
};

const MIN_PASSWORD_LEN = 12;

/**
 * True when the single shared password is missing, too short, or still the
 * placeholder default. The whole security model rests on this one secret, so
 * when it is inadequate the auth surface refuses to authenticate anyone (503)
 * rather than pretend a weak password is protection. Note: an unset password
 * already denies every login (passwordMatches returns false), so the app is
 * closed, never open.
 */
function authBlocked() {
  const p = config.appPassword;
  if (!p || p.length < MIN_PASSWORD_LEN) return true;
  if (/^change-me/i.test(p)) return true; // the .env.example placeholder
  return false;
}

/** Problems that make the app unusable. Returned rather than thrown so the
 *  UI can show them instead of the process dying on boot. */
function validate() {
  const errors = [];
  const warnings = [];

  if (!config.appPassword) {
    errors.push('APP_PASSWORD is not set — no one can log in until it is set to a long random string.');
  } else if (authBlocked()) {
    errors.push(
      `APP_PASSWORD is too weak. Use a random string of at least ${MIN_PASSWORD_LEN} characters; ` +
        'until then the app will refuse every login.'
    );
  }
  if (!config.smtp.user || !config.smtp.pass) {
    errors.push('SMTP_USER and SMTP_PASS are required before any mail can be sent.');
  }
  if (config.isServerless && !config.storage.databaseUrl) {
    errors.push(
      'Running on a serverless host without DATABASE_URL. There is no persistent ' +
        'disk here, so delivery tracking would be lost between requests. Set a Postgres URL.'
    );
  }
  if (config.imap.enabled && (!config.imap.user || !config.imap.pass)) {
    warnings.push('IMAP_ENABLED is true but no IMAP credentials resolved — bounce tracking is off.');
  }
  if (config.isServerless && config.imap.enabled && !process.env.CRON_SECRET) {
    warnings.push(
      'Serverless host with IMAP tracking on, but CRON_SECRET is unset — the scheduled /api/scan ' +
        'calls will be rejected, so bounces will never be recorded. Set CRON_SECRET.'
    );
  }
  // Railway wipes the container filesystem on every redeploy; without a volume
  // or Postgres the JSON store (and all delivery history) silently vanishes.
  const onRailway = Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID);
  if (!config.isServerless && onRailway && !config.storage.databaseUrl) {
    warnings.push(
      'On Railway with the JSON file store and no DATABASE_URL — data is wiped on every redeploy ' +
        'unless a volume is mounted at DATA_DIR. Set DATABASE_URL or attach a volume.'
    );
  }
  if (config.isServerless && config.limits.batchSize > 10) {
    warnings.push('BATCH_SIZE above 10 on a serverless host risks function timeouts.');
  }
  return { errors, warnings };
}

module.exports = { config, validate, authBlocked };
