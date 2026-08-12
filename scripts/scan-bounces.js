'use strict';

/**
 * One-off bounce scan from the command line: `npm run scan-bounces`.
 * Useful for debugging IMAP credentials, and as the command for an external
 * scheduler on hosts without their own cron.
 */

require('dotenv').config();
const { scanBounces } = require('../src/bounces');

scanBounces()
  .then((result) => {
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.error ? 1 : 0);
  })
  .catch((err) => {
    console.error('scan failed:', err);
    process.exit(1);
  });
