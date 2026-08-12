'use strict';

/**
 * Vercel entry point. Vercel gives every request to a function, so the whole
 * Express app (API + static files) is exported here and `vercel.json` rewrites
 * all paths to it.
 *
 * Two things are different on this host:
 *   - There is no writable disk, so DATABASE_URL must point at Postgres.
 *   - There is no long-running process, so the bounce scanner cannot use a
 *     timer. The cron entry in vercel.json calls GET /api/scan instead.
 */

require('dotenv').config();
const { createApp } = require('../server');

module.exports = createApp();
