const { randomUUID } = require('node:crypto');
const db = require('../config/db');
const env = require('../config/env');
const daraja = require('./daraja');

async function getTransactionsForReconciliation(limit = 100) {
  const bounded = Math.max(1, Math.min(250, Number(limit) || 100));
  const result = await db.query(
    `SELECT t.id,t.status,t.mpesa_receipt_number,t.conversation_id,t.originator_conversation_id,
            t.created_at,t.updated_at,
            (SELECT COUNT(*)::int FROM reconciliation_attempts ra WHERE ra.transaction_id=t.id) AS attempt_count,
            EXISTS(SELECT 1 FROM reconciliation_attempts ra WHERE ra.transaction_id=t.id AND ra.status IN ('STARTED','SUBMITTED')
                   AND ra.created_at > NOW() - INTERVAL '10 minutes') AS attempt_in_progress
     FROM transactions t
     WHERE t.status IN ('PENDING_SUBMISSION','SUBMITTED','UNKNOWN','REQUIRES_RECONCILIATION')
       AND t.updated_at < NOW() - ($1::int * INTERVAL '1 minute')
     ORDER BY t.updated_at ASC LIMIT $2`,
    [env.pendingReconciliationMinutes, bounded]
  );
  return result.rows;
}

async function reconcileTransaction({ transactionId, mpesaTransactionId, requestId }) {
  const client = await db.connect();
  let attempt;
  try {
    await client.query('BEGIN');
    const txResult = await client.query('SELECT * FROM transactions WHERE id=$1 FOR UPDATE', [transactionId]);
    if (!txResult.rowCount) throw Object.assign(new Error('Transaction not found'), { statusCode: 404 });
    const tx = txResult.rows[0];
    if (['SUCCESS', 'FAILED'].includes(tx.status)) throw Object.assign(new Error('Terminal transactions cannot be reconciled'), { statusCode: 409 });
    const identifier = mpesaTransactionId || tx.mpesa_receipt_number;
    if (!identifier) throw Object.assign(new Error('A Safaricom M-Pesa transaction ID/receipt is required; internal IDs cannot be queried'), { statusCode: 422 });
    const active = await client.query(
      `SELECT id FROM reconciliation_attempts WHERE transaction_id=$1 AND status IN ('STARTED','SUBMITTED')
       AND created_at > NOW() - INTERVAL '10 minutes' FOR UPDATE`, [transactionId]
    );
    if (active.rowCount) throw Object.assign(new Error('A reconciliation query is already in progress'), { statusCode: 409 });
    const count = await client.query('SELECT COALESCE(MAX(attempt_number),0)::int AS n FROM reconciliation_attempts WHERE transaction_id=$1', [transactionId]);
    const inserted = await client.query(
      `INSERT INTO reconciliation_attempts(id,transaction_id,attempt_number,request_id,status,transaction_identifier)
       VALUES($1,$2,$3,$4,'STARTED',$5) RETURNING *`,
      [randomUUID(), transactionId, count.rows[0].n + 1, requestId || null, identifier]
    );
    attempt = inserted.rows[0];
    await client.query('UPDATE transactions SET status=CASE WHEN status IN (\'SUCCESS\',\'FAILED\') THEN status ELSE \'REQUIRES_RECONCILIATION\' END,updated_at=NOW() WHERE id=$1', [transactionId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }

  try {
    const response = await daraja.queryTransactionStatus({ transactionId: attempt.transaction_identifier });
    const update = await db.query(
      `UPDATE reconciliation_attempts SET status='SUBMITTED',conversation_id=$2,originator_conversation_id=$3,
       response_payload=$4,updated_at=NOW() WHERE id=$1 RETURNING *`,
      [attempt.id, response.ConversationID || null, response.OriginatorConversationID || null, JSON.stringify(response)]
    );
    if (!response.OriginatorConversationID && !response.ConversationID) {
      await db.query('UPDATE reconciliation_attempts SET status=$2,updated_at=NOW() WHERE id=$1', [attempt.id, response.ResponseCode && String(response.ResponseCode) !== '0' ? 'FAILED' : 'SUBMITTED']);
    }
    return update.rows[0];
  } catch (error) {
    await db.query(
      `UPDATE reconciliation_attempts SET status=$2,error_message=$3,updated_at=NOW() WHERE id=$1`,
      [attempt.id, error.operationRequestStarted && error.uncertain ? 'TIMED_OUT' : 'FAILED', String(error.message).slice(0, 500)]
    );
    await db.query(`UPDATE transactions SET status='REQUIRES_RECONCILIATION',updated_at=NOW() WHERE id=$1 AND status NOT IN ('SUCCESS','FAILED')`, [transactionId]);
    throw error;
  }
}

async function runScheduledReconciliation() {
  const lockClient = await db.connect();
  const lock = await lockClient.query('SELECT pg_try_advisory_lock($1) AS acquired', [726341903]);
  if (!lock.rows[0].acquired) { lockClient.release(); return; }
  try {
    const candidates = await getTransactionsForReconciliation(env.reconciliationBatchSize);
    for (const tx of candidates) {
      if (tx.attempt_in_progress || tx.attempt_count >= 5 || !tx.mpesa_receipt_number) continue;
      try {
        await reconcileTransaction({ transactionId: tx.id, mpesaTransactionId: tx.mpesa_receipt_number });
      } catch (error) {
        console.error(JSON.stringify({ level: 'warn', event: 'scheduled_reconciliation_failed', transactionId: tx.id, message: error.message }));
      }
    }
  } finally {
    await lockClient.query('SELECT pg_advisory_unlock($1)', [726341903]);
    lockClient.release();
  }
}

module.exports = { getTransactionsForReconciliation, reconcileTransaction, runScheduledReconciliation };
