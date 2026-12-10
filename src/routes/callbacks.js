const router = require('express').Router();
const db = require('../config/db');

function resultOf(body) { return body?.Result || body?.result || null; }
function parameter(result, name) {
  const list = result?.ResultParameters?.ResultParameter || result?.ResultParameters;
  const item = Array.isArray(list) ? list.find((entry) => entry?.Key === name) : null;
  return item?.Value == null ? null : String(item.Value);
}
function resultAck(description = 'Accepted') { return { ResultCode: 0, ResultDesc: description }; }

async function recordUnmatched(client, eventType, body, requestId) {
  await client.query('INSERT INTO callback_events (event_type,payload,request_id) VALUES ($1,$2,$3)', [eventType, JSON.stringify(body), requestId]);
}

router.post('/result', async (req, res, next) => {
  const result = resultOf(req.body);
  if (!result || typeof result !== 'object' || typeof result.OriginatorConversationID !== 'string' || result.ResultCode == null) {
    return res.status(400).json({ error: 'Invalid Daraja result callback' });
  }
  let client;
  try { client = await db.connect(); } catch (error) { return next(error); }
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT * FROM transactions WHERE originator_conversation_id=$1 FOR UPDATE', [result.OriginatorConversationID]);
    if (!found.rowCount) {
      const action = await client.query('SELECT id FROM operator_actions WHERE originator_conversation_id=$1 FOR UPDATE', [result.OriginatorConversationID]);
      if (action.rowCount) {
        await client.query('INSERT INTO callback_events(event_type,payload,request_id) VALUES($1,$2,$3)', ['OPERATOR_RESULT', JSON.stringify(req.body), req.id]);
        await client.query('UPDATE operator_actions SET callback_payload=$2,callback_received_at=NOW(),updated_at=NOW() WHERE id=$1', [action.rows[0].id, JSON.stringify(req.body)]);
        await client.query('COMMIT');
        return res.status(200).json(resultAck());
      }
      await recordUnmatched(client, 'UNMATCHED_RESULT', req.body, req.id);
      await client.query('COMMIT');
      return res.status(200).json(resultAck('Callback received; no matching transaction found'));
    }
    const tx = found.rows[0];
    await client.query('INSERT INTO callback_events (transaction_id,event_type,payload,request_id) VALUES ($1,$2,$3,$4)', [tx.id, 'B2C_RESULT', JSON.stringify(req.body), req.id]);
    if (!['SUCCESS', 'FAILED'].includes(tx.status)) {
      const success = Number(result.ResultCode) === 0;
      await client.query(
        `UPDATE transactions SET status=$2,result_code=$3,result_description=$4,mpesa_receipt_number=$5,
         conversation_id=COALESCE(conversation_id,$6),result_payload=$7,completed_at=NOW(),updated_at=NOW() WHERE id=$1`,
        [tx.id, success ? 'SUCCESS' : 'FAILED', String(result.ResultCode).slice(0, 30), String(result.ResultDesc || '').slice(0, 1000),
          parameter(result, 'TransactionReceipt') || parameter(result, 'MpesaReceiptNumber'), result.ConversationID || null, JSON.stringify(req.body)]
      );
    }
    await client.query('COMMIT');
    return res.status(200).json(resultAck());
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally { client.release(); }
});

router.post('/timeout', async (req, res, next) => {
  const payload = req.body || {};
  if (typeof payload !== 'object' || Array.isArray(payload)) return res.status(400).json({ error: 'Invalid Daraja timeout callback' });
  const result = resultOf(payload);
  const originatorId = payload.OriginatorConversationID || result?.OriginatorConversationID;
  const conversationId = payload.ConversationID || result?.ConversationID;
  if (!originatorId && !conversationId) {
    try {
      await db.query('INSERT INTO callback_events (event_type,payload,request_id) VALUES ($1,$2,$3)', ['TIMEOUT_UNCORRELATED', JSON.stringify(payload), req.id]);
      return res.status(200).json(resultAck('Timeout received for manual correlation'));
    } catch (error) { return next(error); }
  }
  let client;
  try { client = await db.connect(); } catch (error) { return next(error); }
  try {
    await client.query('BEGIN');
    const found = await client.query(
      'SELECT * FROM transactions WHERE ($1::text IS NOT NULL AND originator_conversation_id=$1) OR ($2::text IS NOT NULL AND conversation_id=$2) FOR UPDATE',
      [originatorId || null, conversationId || null]
    );
    if (!found.rowCount) {
      const action = await client.query(
        'SELECT id FROM operator_actions WHERE ($1::text IS NOT NULL AND originator_conversation_id=$1) OR ($2::text IS NOT NULL AND conversation_id=$2) FOR UPDATE',
        [originatorId || null, conversationId || null]
      );
      if (action.rowCount) {
        await client.query('INSERT INTO callback_events(event_type,payload,request_id) VALUES($1,$2,$3)', ['OPERATOR_TIMEOUT', JSON.stringify(payload), req.id]);
        await client.query("UPDATE operator_actions SET outcome='UNCERTAIN',callback_payload=$2,callback_received_at=NOW(),updated_at=NOW() WHERE id=$1", [action.rows[0].id, JSON.stringify(payload)]);
      } else await recordUnmatched(client, 'UNMATCHED_TIMEOUT', payload, req.id);
    }
    else {
      const tx = found.rows[0];
      await client.query('INSERT INTO callback_events(transaction_id,event_type,payload,request_id) VALUES($1,$2,$3,$4)', [tx.id, 'B2C_TIMEOUT', JSON.stringify(payload), req.id]);
      await client.query(
        `UPDATE transactions SET status=CASE WHEN status IN ('SUCCESS','FAILED') THEN status ELSE 'UNKNOWN' END,
         timeout_payload=$2,updated_at=NOW() WHERE id=$1`, [tx.id, JSON.stringify(payload)]
      );
    }
    await client.query('COMMIT');
    return res.status(200).json(resultAck('Timeout notification received'));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally { client.release(); }
});

async function statusCallback(req, res, next, timedOut) {
  const payload = req.body || {};
  const result = resultOf(payload);
  if (typeof payload !== 'object' || Array.isArray(payload) || (!timedOut && (!result || typeof result !== 'object' || result.ResultCode == null))) {
    return res.status(400).json({ error: 'Invalid Transaction Status callback' });
  }
  const originatorId = payload.OriginatorConversationID || result?.OriginatorConversationID;
  const conversationId = payload.ConversationID || result?.ConversationID;
  if (!originatorId && !conversationId) {
    try {
      await db.query('INSERT INTO callback_events(event_type,payload,request_id) VALUES($1,$2,$3)', [timedOut ? 'STATUS_TIMEOUT_UNCORRELATED' : 'STATUS_RESULT_UNCORRELATED', JSON.stringify(payload), req.id]);
      return res.status(200).json(resultAck('Status callback received for manual correlation'));
    } catch (error) { return next(error); }
  }
  let client;
  try { client = await db.connect(); } catch (error) { return next(error); }
  try {
    await client.query('BEGIN');
    const attemptQuery = await client.query(
      `SELECT ra.*,t.status AS transaction_status FROM reconciliation_attempts ra
       JOIN transactions t ON t.id=ra.transaction_id
       WHERE ($1::text IS NOT NULL AND ra.originator_conversation_id=$1)
          OR ($2::text IS NOT NULL AND ra.conversation_id=$2)
       FOR UPDATE OF ra,t`, [originatorId || null, conversationId || null]
    );
    if (!attemptQuery.rowCount) {
      await recordUnmatched(client, timedOut ? 'UNMATCHED_STATUS_TIMEOUT' : 'UNMATCHED_STATUS_RESULT', payload, req.id);
      await client.query('COMMIT');
      return res.status(200).json(resultAck('Status callback received; no matching query found'));
    }
    const attempt = attemptQuery.rows[0];
    const type = timedOut ? 'STATUS_TIMEOUT' : 'STATUS_RESULT';
    await client.query('INSERT INTO callback_events(transaction_id,event_type,payload,request_id) VALUES($1,$2,$3,$4)', [attempt.transaction_id, type, JSON.stringify(payload), req.id]);
    await client.query(
      'UPDATE reconciliation_attempts SET status=$2,callback_payload=$3,updated_at=NOW() WHERE id=$1',
      [attempt.id, timedOut ? 'TIMED_OUT' : 'COMPLETED', JSON.stringify(payload)]
    );
    if (timedOut) {
      await client.query(
        `UPDATE transactions SET status=CASE WHEN status IN ('SUCCESS','FAILED') THEN status ELSE 'REQUIRES_RECONCILIATION' END,updated_at=NOW() WHERE id=$1`,
        [attempt.transaction_id]
      );
    } else if (Number(result?.ResultCode) === 0 && !['SUCCESS', 'FAILED'].includes(attempt.transaction_status)) {
      const status = (parameter(result, 'TransactionStatus') || '').toLowerCase();
      const receipt = parameter(result, 'MpesaReceiptNumber') || parameter(result, 'TransactionReceipt');
      const mapped = status === 'completed' || status === 'success' ? 'SUCCESS' :
        ['failed', 'cancelled', 'reversed'].includes(status) ? 'FAILED' : 'REQUIRES_RECONCILIATION';
      await client.query(
        `UPDATE transactions SET status=$2,mpesa_receipt_number=COALESCE($3,mpesa_receipt_number),
         result_code=$4,result_description=$5,result_payload=$6,
         completed_at=CASE WHEN $2 IN ('SUCCESS','FAILED') THEN NOW() ELSE completed_at END,updated_at=NOW() WHERE id=$1`,
        [attempt.transaction_id, mapped, receipt, String(result.ResultCode), String(result.ResultDesc || status || 'Status query result').slice(0, 1000), JSON.stringify(payload)]
      );
    }
    await client.query('COMMIT');
    return res.status(200).json(resultAck());
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return next(error);
  } finally { client.release(); }
}

router.post('/transaction-status/result', (req, res, next) => statusCallback(req, res, next, false));
router.post('/transaction-status/timeout', (req, res, next) => statusCallback(req, res, next, true));

module.exports = router;
