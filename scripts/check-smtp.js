'use strict';

/**
 * Verifies SMTP host, port and credentials without sending anything:
 * `npm run check-smtp`. Run this first when mail will not go out — it
 * separates "wrong password" from "wrong template".
 */

require('dotenv').config();
const { config } = require('../src/config');
const { verifyConnection, closeTransport } = require('../src/mailer');

(async () => {
  console.log(`Connecting to ${config.smtp.host}:${config.smtp.port} as ${config.smtp.user || '(no user set)'} …`);
  const result = await verifyConnection();
  if (result.ok) {
    console.log('\n  ✓ SMTP login works. You are ready to send.\n');
  } else {
    console.error(`\n  ✗ ${result.error}\n`);
  }
  closeTransport();
  process.exit(result.ok ? 0 : 1);
})();
