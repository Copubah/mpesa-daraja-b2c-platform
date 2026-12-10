const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const { randomUUID } = require('node:crypto');

const integrationTest = process.env.TEST_DATABASE_URL ? test : test.skip;

integrationTest('migrations and duplicate callback state transitions work in PostgreSQL', async () => {
  const schema = `it_${randomUUID().replaceAll('-', '')}`;
  const admin = new Client({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.connect();
  let pool;
  let server;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await admin.query(`SET search_path TO "${schema}"`);
    const migrationDir = path.join(__dirname, '..', 'db', 'migrations');
    for (const file of fs.readdirSync(migrationDir).filter((name) => name.endsWith('.sql')).sort()) {
      await admin.query(fs.readFileSync(path.join(migrationDir, file), 'utf8'));
    }

    const dbUrl = new URL(process.env.TEST_DATABASE_URL);
    dbUrl.searchParams.set('options', `-c search_path=${schema}`);
    process.env.DATABASE_URL = dbUrl.toString();
    process.env.API_KEY = 'integration-api-key';
    const app = require('../src/app');
    pool = require('../src/config/db');
    const id = randomUUID();
    await pool.query(
      `INSERT INTO transactions(id,idempotency_key,phone_number,amount,command_id,remarks,status,originator_conversation_id)
       VALUES($1,$2,$3,$4,$5,$6,'SUBMITTED',$7)`,
      [id, `it-${id}`, '254712345678', 10, 'BusinessPayment', 'integration', 'originator-integration']
    );
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/v1/mpesa/b2c/result`;
    const send = (code, desc) => fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ Result: {
        OriginatorConversationID: 'originator-integration', ResultCode: code, ResultDesc: desc,
        ResultParameters: { ResultParameter: [{ Key: 'TransactionReceipt', Value: 'TEST-RECEIPT' }] }
      } })
    });
    assert.equal((await send(0, 'Successful')).status, 200);
    assert.equal((await send(1, 'Duplicate failure must not overwrite')).status, 200);
    const tx = await pool.query('SELECT status,mpesa_receipt_number FROM transactions WHERE id=$1', [id]);
    assert.equal(tx.rows[0].status, 'SUCCESS');
    assert.equal(tx.rows[0].mpesa_receipt_number, 'TEST-RECEIPT');
    const events = await pool.query("SELECT COUNT(*)::int AS n FROM callback_events WHERE transaction_id=$1 AND event_type='B2C_RESULT'", [id]);
    assert.equal(events.rows[0].n, 2);
    await assert.rejects(pool.query("UPDATE transactions SET status='FAILED' WHERE id=$1", [id]));
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await admin.end();
  }
});
