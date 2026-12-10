require('dotenv').config();
const env = require('./config/env');
const app = require('./app');
const db = require('./config/db');
const { runScheduledReconciliation } = require('./services/reconciliation');

async function start() {
  await db.query('SELECT 1');
  const server = app.listen(env.port, '0.0.0.0', () => {
    console.log(`M-Pesa B2C API listening on port ${env.port}`);
  });
  const reconciliationTimer = setInterval(() => {
    runScheduledReconciliation().catch((error) => {
      console.error(JSON.stringify({ level: 'error', event: 'reconciliation_worker_error', message: error.message }));
    });
  }, env.reconciliationIntervalMs);
  reconciliationTimer.unref();

  const shutdown = (signal) => {
    console.log(`${signal} received; shutting down`);
    clearInterval(reconciliationTimer);
    server.close(async () => {
      await db.end();
      process.exit(0);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start().catch((error) => {
  console.error('Startup failed:', error.message);
  process.exit(1);
});
