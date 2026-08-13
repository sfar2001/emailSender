'use strict';

const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { config } = require('./config');

/**
 * Storage layer with two interchangeable drivers behind one interface:
 *
 *   - FileStore     zero dependencies, a single JSON file. Default. Good for
 *                   local use and for hosts with a persistent disk (Railway,
 *                   Render, a VPS).
 *   - PostgresStore used automatically when DATABASE_URL is set. Required on
 *                   serverless hosts, which have no writable disk.
 *
 * Keeping the two behind one interface is what makes the app host-agnostic:
 * nothing above this file knows or cares which one is live.
 *
 * Message status lifecycle:
 *   queued -> sending -> sent -> presumed_delivered
 *                          \-> bounced
 *                     \-> failed          (SMTP refused it outright)
 *                     \-> skipped         (daily limit reached)
 *
 * A campaign runs in one of two modes:
 *   'template'   one subject/body for everyone, personalised by placeholders
 *   'individual' each recipient carries their own subject/body
 * In individual mode the per-message columns are filled; in template mode they
 * are null and the campaign's own subject/body is used. Resolution always goes
 * through resolveContent() so both modes read the same downstream.
 */

const STATUS = Object.freeze({
  QUEUED: 'queued',
  SENDING: 'sending',
  SENT: 'sent',
  PRESUMED_DELIVERED: 'presumed_delivered',
  DELIVERED: 'delivered',
  BOUNCED: 'bounced',
  FAILED: 'failed',
  SKIPPED: 'skipped',
});

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(9).toString('hex')}`;
}

function nowIso() {
  return new Date().toISOString();
}

/* ------------------------------------------------------------------------- */
/* JSON file driver                                                           */
/* ------------------------------------------------------------------------- */

class FileStore {
  constructor(dir) {
    this.dir = path.resolve(dir);
    this.file = path.join(this.dir, 'db.json');
    this.data = { campaigns: [], messages: [], contacts: [], meta: {} };
    // Serialises writes so two concurrent requests cannot interleave and
    // truncate the file.
    this._writeChain = Promise.resolve();
    this._dirty = false; // set by deferred updateMessage, cleared by commit
  }

  get driver() {
    return 'file';
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    try {
      const raw = await fsp.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = {
        campaigns: Array.isArray(parsed.campaigns) ? parsed.campaigns : [],
        messages: Array.isArray(parsed.messages) ? parsed.messages : [],
        contacts: Array.isArray(parsed.contacts) ? parsed.contacts : [],
        meta: parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {},
      };
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // A corrupt file should not be silently discarded — move it aside.
        if (err instanceof SyntaxError) {
          const backup = `${this.file}.corrupt-${Date.now()}`;
          await fsp.rename(this.file, backup).catch(() => {});
          console.error(`[store] db.json was unreadable, moved to ${backup}`);
        } else {
          throw err;
        }
      }
      await this._flush();
    }
  }

  _flush() {
    this._writeChain = this._writeChain.then(async () => {
      const tmp = `${this.file}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(this.data));
      await fsp.rename(tmp, this.file); // atomic on the same filesystem
    });
    return this._writeChain.catch((err) => {
      console.error('[store] failed to persist:', err.message);
    });
  }

  async createCampaign({ subject, body, isHtml, fromName, recipients, mode = 'template' }) {
    const campaign = {
      id: newId('cmp'),
      created_at: nowIso(),
      subject,
      body,
      is_html: Boolean(isHtml),
      from_name: fromName,
      mode,
      total: recipients.length,
    };
    const messages = recipients.map((r) => ({
      id: newId('msg'),
      campaign_id: campaign.id,
      email: r.email,
      name: r.name || '',
      client: r.client || '',
      // Only set in individual mode; null means "inherit from the campaign".
      subject: r.subject || null,
      body: r.body || null,
      is_html: r.isHtml === undefined ? null : Boolean(r.isHtml),
      status: STATUS.QUEUED,
      provider_message_id: null,
      error: null,
      bounce_type: null,
      bounce_reason: null,
      sent_at: null,
      updated_at: campaign.created_at,
    }));
    this.data.campaigns.unshift(campaign);
    this.data.messages.push(...messages);
    await this._flush();
    return { campaign, messages };
  }

  async getCampaign(id) {
    const campaign = this.data.campaigns.find((c) => c.id === id);
    if (!campaign) return null;
    const messages = this.data.messages.filter((m) => m.campaign_id === id);
    return { ...campaign, messages };
  }

  async listCampaigns(limit = 25) {
    // One pass over messages to tally every campaign, instead of re-filtering
    // the whole array once per returned campaign.
    const tally = new Map();
    for (const m of this.data.messages) {
      let t = tally.get(m.campaign_id);
      if (!t) {
        t = {};
        tally.set(m.campaign_id, t);
      }
      t[m.status] = (t[m.status] || 0) + 1;
    }
    return this.data.campaigns.slice(0, limit).map((c) => ({
      ...c,
      body: undefined,
      counts: tally.get(c.id) || {},
    }));
  }

  async getMessagesByIds(ids) {
    const wanted = new Set(ids);
    return this.data.messages.filter((m) => wanted.has(m.id));
  }

  /** Lowercased addresses that must never be mailed again (permanent bounces). */
  async getSuppressedEmails() {
    const set = new Set();
    for (const m of this.data.messages) {
      if (m.status === STATUS.BOUNCED || m.bounce_type === 'permanent') {
        set.add(String(m.email).toLowerCase());
      }
    }
    return set;
  }

  /** Every address already in the database — sent messages AND saved contacts. */
  async getAllKnownEmails() {
    const set = new Set();
    for (const m of this.data.messages) if (m.email) set.add(String(m.email).toLowerCase());
    for (const c of this.data.contacts) if (c.email) set.add(String(c.email).toLowerCase());
    return set;
  }

  /** The saved contact (if any) plus every past send to one address. */
  async getContactHistory(email) {
    const key = String(email).toLowerCase();
    const campById = new Map(this.data.campaigns.map((c) => [c.id, c]));
    const messages = this.data.messages
      .filter((m) => String(m.email).toLowerCase() === key)
      .map((m) => ({
        email: m.email,
        name: m.name,
        client: m.client,
        subject: m.subject || (campById.get(m.campaign_id) || {}).subject || '',
        status: m.status,
        sent_at: m.sent_at,
        bounce_reason: m.bounce_reason,
      }))
      .sort((a, b) => (String(a.sent_at || '') < String(b.sent_at || '') ? 1 : -1));
    const contact = this.data.contacts.find((c) => String(c.email).toLowerCase() === key) || null;
    return { contact, messages };
  }

  /** All saved contacts, most-recently-mailed first, with their send counts. */
  async listContacts(limit = 500) {
    return [...this.data.contacts]
      .sort((a, b) => {
        const la = a.last_sent_at || '';
        const lb = b.last_sent_at || '';
        if (la !== lb) return la < lb ? 1 : -1;
        return (b.times_sent || 0) - (a.times_sent || 0);
      })
      .slice(0, limit)
      .map((c) => ({
        email: c.email,
        name: c.name,
        client: c.client,
        category: c.category,
        location: c.location,
        times_sent: c.times_sent || 0,
        last_sent_at: c.last_sent_at,
      }));
  }

  /**
   * Insert or update contacts (the saved leads list). Non-empty fields
   * overwrite; blanks leave the stored value alone. With { sent: true } it also
   * bumps the send counter and timestamp.
   */
  async upsertContacts(list, opts = {}) {
    const byEmail = new Map(this.data.contacts.map((c) => [c.email.toLowerCase(), c]));
    let added = 0;
    for (const r of list) {
      const email = String((r && r.email) || '').trim();
      if (!email) continue;
      const key = email.toLowerCase();
      let c = byEmail.get(key);
      if (!c) {
        c = {
          id: newId('con'),
          email,
          name: '',
          client: '',
          category: '',
          location: '',
          created_at: nowIso(),
          updated_at: nowIso(),
          times_sent: 0,
          last_sent_at: null,
        };
        this.data.contacts.push(c);
        byEmail.set(key, c);
        added += 1;
      }
      if (r.name) c.name = String(r.name).slice(0, 200);
      if (r.client) c.client = String(r.client).slice(0, 200);
      if (r.category) c.category = String(r.category).slice(0, 60);
      if (r.location) c.location = String(r.location).slice(0, 200);
      c.updated_at = nowIso();
      if (opts.sent) {
        c.times_sent = (c.times_sent || 0) + 1;
        c.last_sent_at = nowIso();
      }
    }
    await this._flush();
    this._dirty = false;
    return { added, total: this.data.contacts.length };
  }

  async updateMessage(id, patch, opts = {}) {
    const msg = this.data.messages.find((m) => m.id === id);
    if (!msg) return null;
    Object.assign(msg, patch, { updated_at: nowIso() });
    // Deferred writes mutate in memory and are flushed later by commit(), which
    // collapses the per-message full-file rewrites during a send batch.
    if (opts.defer) {
      this._dirty = true;
      return msg;
    }
    await this._flush();
    this._dirty = false;
    return msg;
  }

  /** Persist any writes made with { defer: true } since the last flush. */
  async commit() {
    if (this._dirty) {
      this._dirty = false;
      await this._flush();
    }
  }

  async findMessageByProviderId(providerMessageId) {
    return this.data.messages.find((m) => m.provider_message_id === providerMessageId) || null;
  }

  async findRecentSentToEmail(email, sinceIso) {
    const lower = String(email).toLowerCase();
    const candidates = this.data.messages.filter(
      (m) => m.email.toLowerCase() === lower && m.sent_at && m.sent_at >= sinceIso
    );
    candidates.sort((a, b) => (a.sent_at < b.sent_at ? 1 : -1));
    return candidates[0] || null;
  }

  async countSentSince(sinceIso) {
    return this.data.messages.filter((m) => m.sent_at && m.sent_at >= sinceIso).length;
  }

  async promotePresumedDelivered(graceMs) {
    const cutoff = new Date(Date.now() - graceMs).toISOString();
    const due = this.data.messages.filter(
      (m) => m.status === STATUS.SENT && m.sent_at && m.sent_at <= cutoff
    );
    for (const m of due) {
      m.status = STATUS.PRESUMED_DELIVERED;
      m.updated_at = nowIso();
    }
    if (due.length) await this._flush();
    return due.length;
  }

  async getMeta(key) {
    return Object.prototype.hasOwnProperty.call(this.data.meta, key) ? this.data.meta[key] : null;
  }

  async setMeta(key, value) {
    this.data.meta[key] = value;
    await this._flush();
  }

  async close() {
    await this._writeChain;
  }
}

/* ------------------------------------------------------------------------- */
/* Postgres driver                                                            */
/* ------------------------------------------------------------------------- */

class PostgresStore {
  constructor(connectionString) {
    // Required lazily so the pg package is only needed when actually used.
    const { Pool } = require('pg');
    const needsSsl = !/localhost|127\.0\.0\.1/.test(connectionString);
    this.pool = new Pool({
      connectionString,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
      max: 5,
    });
  }

  get driver() {
    return 'postgres';
  }

  async init() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS campaigns (
        id          TEXT PRIMARY KEY,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        subject     TEXT NOT NULL,
        body        TEXT NOT NULL,
        is_html     BOOLEAN NOT NULL DEFAULT false,
        from_name   TEXT,
        mode        TEXT NOT NULL DEFAULT 'template',
        total       INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS messages (
        id                  TEXT PRIMARY KEY,
        campaign_id         TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        email               TEXT NOT NULL,
        name                TEXT DEFAULT '',
        client              TEXT DEFAULT '',
        subject             TEXT,
        body                TEXT,
        is_html             BOOLEAN,
        status              TEXT NOT NULL DEFAULT 'queued',
        provider_message_id TEXT,
        error               TEXT,
        bounce_type         TEXT,
        bounce_reason       TEXT,
        sent_at             TIMESTAMPTZ,
        updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value JSONB
      );
      CREATE TABLE IF NOT EXISTS contacts (
        email        TEXT PRIMARY KEY,
        name         TEXT DEFAULT '',
        client       TEXT DEFAULT '',
        category     TEXT DEFAULT '',
        location     TEXT DEFAULT '',
        created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
        times_sent   INTEGER NOT NULL DEFAULT 0,
        last_sent_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS messages_campaign_idx ON messages(campaign_id);
      CREATE INDEX IF NOT EXISTS messages_provider_idx ON messages(provider_message_id);
      CREATE INDEX IF NOT EXISTS messages_email_sent_idx ON messages(lower(email), sent_at);
      CREATE INDEX IF NOT EXISTS messages_status_sent_idx ON messages(status, sent_at);

      -- Idempotent migrations, so a database created by an earlier version of
      -- this app gains the per-recipient columns instead of erroring on insert.
      ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS mode    TEXT NOT NULL DEFAULT 'template';
      ALTER TABLE messages  ADD COLUMN IF NOT EXISTS subject TEXT;
      ALTER TABLE messages  ADD COLUMN IF NOT EXISTS body    TEXT;
      ALTER TABLE messages  ADD COLUMN IF NOT EXISTS is_html BOOLEAN;
    `);
  }

  async createCampaign({ subject, body, isHtml, fromName, recipients, mode = 'template' }) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const campaignId = newId('cmp');
      const { rows: cRows } = await client.query(
        `INSERT INTO campaigns (id, subject, body, is_html, from_name, mode, total)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [campaignId, subject, body, Boolean(isHtml), fromName, mode, recipients.length]
      );

      // One multi-row INSERT rather than N round trips. Chunked because
      // Postgres caps a statement at 65535 bound parameters.
      const COLUMNS = 8;
      const CHUNK = Math.floor(60000 / COLUMNS);
      const mRows = [];
      for (let start = 0; start < recipients.length; start += CHUNK) {
        const slice = recipients.slice(start, start + CHUNK);
        const values = [];
        const placeholders = slice.map((r, i) => {
          const base = i * COLUMNS;
          values.push(
            newId('msg'),
            campaignId,
            r.email,
            r.name || '',
            r.client || '',
            r.subject || null,
            r.body || null,
            r.isHtml === undefined ? null : Boolean(r.isHtml)
          );
          return `(${Array.from({ length: COLUMNS }, (_, k) => `$${base + k + 1}`).join(',')})`;
        });
        const { rows } = await client.query(
          `INSERT INTO messages (id, campaign_id, email, name, client, subject, body, is_html)
           VALUES ${placeholders.join(',')} RETURNING *`,
          values
        );
        mRows.push(...rows);
      }
      await client.query('COMMIT');
      return { campaign: cRows[0], messages: mRows };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async getCampaign(id) {
    const { rows } = await this.pool.query('SELECT * FROM campaigns WHERE id = $1', [id]);
    if (!rows.length) return null;
    const { rows: messages } = await this.pool.query(
      'SELECT * FROM messages WHERE campaign_id = $1 ORDER BY email',
      [id]
    );
    return { ...rows[0], messages };
  }

  async listCampaigns(limit = 25) {
    const { rows } = await this.pool.query(
      `SELECT c.id, c.created_at, c.subject, c.is_html, c.from_name, c.mode, c.total,
              json_object_agg(m.status, m.n) FILTER (WHERE m.status IS NOT NULL) AS counts
         FROM campaigns c
         LEFT JOIN (
           SELECT campaign_id, status, count(*)::int AS n
             FROM messages GROUP BY campaign_id, status
         ) m ON m.campaign_id = c.id
        GROUP BY c.id
        ORDER BY c.created_at DESC
        LIMIT $1`,
      [limit]
    );
    return rows.map((r) => ({ ...r, counts: r.counts || {} }));
  }

  async getMessagesByIds(ids) {
    if (!ids.length) return [];
    const { rows } = await this.pool.query('SELECT * FROM messages WHERE id = ANY($1)', [ids]);
    return rows;
  }

  // opts is accepted for interface parity with FileStore; Postgres writes are
  // already durable per statement, so there is nothing to defer.
  async updateMessage(id, patch, _opts = {}) {
    const allowed = [
      'status',
      'provider_message_id',
      'error',
      'bounce_type',
      'bounce_reason',
      'sent_at',
    ];
    const keys = Object.keys(patch).filter((k) => allowed.includes(k));
    if (!keys.length) return null;
    const sets = keys.map((k, i) => `${k} = $${i + 2}`);
    sets.push('updated_at = now()');
    const { rows } = await this.pool.query(
      `UPDATE messages SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
      [id, ...keys.map((k) => patch[k])]
    );
    return rows[0] || null;
  }

  async commit() {
    /* no-op: every Postgres write is already committed */
  }

  async getSuppressedEmails() {
    const { rows } = await this.pool.query(
      "SELECT DISTINCT lower(email) AS email FROM messages WHERE status = 'bounced' OR bounce_type = 'permanent'"
    );
    return new Set(rows.map((r) => r.email));
  }

  async getAllKnownEmails() {
    const { rows } = await this.pool.query(
      'SELECT lower(email) AS email FROM messages UNION SELECT lower(email) AS email FROM contacts'
    );
    return new Set(rows.map((r) => r.email));
  }

  async getContactHistory(email) {
    const { rows: messages } = await this.pool.query(
      `SELECT m.email, m.name, m.client, COALESCE(NULLIF(m.subject, ''), c.subject) AS subject,
              m.status, m.sent_at, m.bounce_reason
         FROM messages m LEFT JOIN campaigns c ON c.id = m.campaign_id
        WHERE lower(m.email) = lower($1)
        ORDER BY m.sent_at DESC NULLS LAST, m.updated_at DESC
        LIMIT 50`,
      [email]
    );
    const { rows: con } = await this.pool.query('SELECT * FROM contacts WHERE lower(email) = lower($1) LIMIT 1', [email]);
    return { contact: con[0] || null, messages };
  }

  async listContacts(limit = 500) {
    const { rows } = await this.pool.query(
      `SELECT email, name, client, category, location, times_sent, last_sent_at
         FROM contacts ORDER BY last_sent_at DESC NULLS LAST, times_sent DESC LIMIT $1`,
      [limit]
    );
    return rows;
  }

  async upsertContacts(list, opts = {}) {
    if (!list || !list.length) return { added: 0 };
    const sentInc = opts.sent ? 1 : 0;
    const sentAt = opts.sent ? new Date().toISOString() : null;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const r of list) {
        const email = String((r && r.email) || '').trim().toLowerCase();
        if (!email) continue;
        await client.query(
          `INSERT INTO contacts (email, name, client, category, location, times_sent, last_sent_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (email) DO UPDATE SET
             name       = COALESCE(NULLIF(EXCLUDED.name, ''), contacts.name),
             client     = COALESCE(NULLIF(EXCLUDED.client, ''), contacts.client),
             category   = COALESCE(NULLIF(EXCLUDED.category, ''), contacts.category),
             location   = COALESCE(NULLIF(EXCLUDED.location, ''), contacts.location),
             updated_at = now(),
             times_sent = contacts.times_sent + $6,
             last_sent_at = COALESCE($7, contacts.last_sent_at)`,
          [
            email,
            String((r && r.name) || '').slice(0, 200),
            String((r && r.client) || '').slice(0, 200),
            String((r && r.category) || '').slice(0, 60),
            String((r && r.location) || '').slice(0, 200),
            sentInc,
            sentAt,
          ]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    return { ok: true };
  }

  async findMessageByProviderId(providerMessageId) {
    const { rows } = await this.pool.query(
      'SELECT * FROM messages WHERE provider_message_id = $1 LIMIT 1',
      [providerMessageId]
    );
    return rows[0] || null;
  }

  async findRecentSentToEmail(email, sinceIso) {
    const { rows } = await this.pool.query(
      `SELECT * FROM messages
        WHERE lower(email) = lower($1) AND sent_at IS NOT NULL AND sent_at >= $2
        ORDER BY sent_at DESC LIMIT 1`,
      [email, sinceIso]
    );
    return rows[0] || null;
  }

  async countSentSince(sinceIso) {
    const { rows } = await this.pool.query(
      'SELECT count(*)::int AS n FROM messages WHERE sent_at IS NOT NULL AND sent_at >= $1',
      [sinceIso]
    );
    return rows[0].n;
  }

  async promotePresumedDelivered(graceMs) {
    const cutoff = new Date(Date.now() - graceMs).toISOString();
    const { rowCount } = await this.pool.query(
      `UPDATE messages SET status = $1, updated_at = now()
        WHERE status = $2 AND sent_at IS NOT NULL AND sent_at <= $3`,
      [STATUS.PRESUMED_DELIVERED, STATUS.SENT, cutoff]
    );
    return rowCount;
  }

  async getMeta(key) {
    const { rows } = await this.pool.query('SELECT value FROM meta WHERE key = $1', [key]);
    return rows.length ? rows[0].value : null;
  }

  async setMeta(key, value) {
    await this.pool.query(
      `INSERT INTO meta (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, JSON.stringify(value)]
    );
  }

  async close() {
    await this.pool.end();
  }
}

/* ------------------------------------------------------------------------- */

function tallyStatuses(messages) {
  const counts = {};
  for (const m of messages) counts[m.status] = (counts[m.status] || 0) + 1;
  return counts;
}

let instance = null;

/** Returns the singleton store, creating and initialising it on first call. */
async function getStore() {
  if (instance) return instance;
  instance = config.storage.databaseUrl
    ? new PostgresStore(config.storage.databaseUrl)
    : new FileStore(config.storage.dataDir);
  await instance.init();
  console.log(`[store] using ${instance.driver} driver`);
  return instance;
}

module.exports = { getStore, STATUS, tallyStatuses, newId };
