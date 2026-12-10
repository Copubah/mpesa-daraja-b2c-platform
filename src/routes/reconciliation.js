const router = require('express').Router();
const { z } = require('zod');
const { randomUUID } = require('node:crypto');
const apiKey = require('../middleware/operatorKey');
const db = require('../config/db');
const daraja = require('../services/daraja');
const { getTransactionsForReconciliation, reconcileTransaction } = require('../services/reconciliation');

router.use(apiKey);

router.get('/pending', async (req, res, next) => {
  try {
    const transactions = await getTransactionsForReconciliation(req.query.limit);
    res.json({ count: transactions.length, transactions });
  } catch (error) { next(error); }
});

router.get('/:id/attempts', async (req, res, next) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid transaction ID' });
  }
  try {
    const result = await db.query(
      `SELECT id,transaction_id,attempt_number,status,transaction_identifier,conversation_id,
              originator_conversation_id,response_payload,callback_payload,error_message,created_at,updated_at
       FROM reconciliation_attempts WHERE transaction_id=$1 ORDER BY attempt_number`, [req.params.id]
    );
    return res.json({ attempts: result.rows });
  } catch (error) { return next(error); }
});

router.post('/:id/reconcile', async (req, res, next) => {
  const parsed = z.object({ transactionId: z.string().trim().min(1).max(100).optional() }).strict().safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: 'Invalid reconciliation request' });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid transaction ID' });
  }
  try {
    const attempt = await reconcileTransaction({ transactionId: req.params.id, mpesaTransactionId: parsed.data.transactionId, requestId: req.id });
    return res.status(202).json({ message: 'Status query submitted; final status arrives asynchronously', attempt });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    return next(error);
  }
});

async function auditedCall(req, res, next, actionType, requestPayload, operation, transactionId = null) {
  const actionId = randomUUID();
  let persisted = false;
  try {
    await db.query(
      `INSERT INTO operator_actions(id,action_type,transaction_id,request_id,request_payload,outcome)
       VALUES($1,$2,$3,$4,$5,'STARTED')`,
      [actionId, actionType, transactionId, req.id, JSON.stringify(requestPayload)]
    );
    persisted = true;
    const response = await operation();
    await db.query(
      `UPDATE operator_actions SET outcome='ACCEPTED',response_payload=$2,conversation_id=$3,
       originator_conversation_id=$4,updated_at=NOW() WHERE id=$1`,
      [actionId, JSON.stringify(response), response.ConversationID || null, response.OriginatorConversationID || null]
    );
    return res.status(202).json({ actionId, message: 'Request accepted by Daraja for asynchronous processing', daraja: response });
  } catch (error) {
    if (!persisted) return next(error);
    const uncertain = error.operationRequestStarted ? (error.uncertain ?? !error.response) : false;
    await db.query(
      'UPDATE operator_actions SET outcome=$2,error_message=$3,updated_at=NOW() WHERE id=$1',
      [actionId, uncertain ? 'UNCERTAIN' : 'FAILED', String(error.message).slice(0, 500)]
    ).catch(() => {});
    if (error.response) return res.status(502).json({ actionId, error: 'Daraja rejected the operator request', detail: String(error.message).slice(0, 300) });
    return res.status(202).json({ actionId, error: 'Request outcome is uncertain; inspect Daraja and callback audit before retrying' });
  }
}

router.post('/account-balance', (req, res, next) => {
  if (Object.keys(req.body || {}).length) return res.status(400).json({ error: 'Account balance request does not accept a body' });
  return auditedCall(req, res, next, 'ACCOUNT_BALANCE', {}, () => daraja.queryAccountBalance());
});

router.post('/reversal', (req, res, next) => {
  const parsed = z.object({
    transactionId: z.string().trim().min(1).max(100),
    amount: z.number().int().positive().max(250000),
    receiverParty: z.string().trim().min(1).max(20),
    receiverIdentifierType: z.coerce.string().refine((value) => ['1', '2', '4'].includes(value), 'Must be 1, 2, or 4'),
    remarks: z.string().trim().min(1).max(100).default('Reversal request'),
    occasion: z.string().trim().max(100).optional()
  }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
  const { transactionId, ...request } = parsed.data;
  return auditedCall(req, res, next, 'REVERSAL', { transactionId, ...request },
    () => daraja.requestReversal({ transactionId, ...request }), null);
});

router.get('/actions/:id', async (req, res, next) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid action ID' });
  }
  try {
    const result = await db.query('SELECT * FROM operator_actions WHERE id=$1', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Operator action not found' });
    return res.json({ action: result.rows[0] });
  } catch (error) { return next(error); }
});

module.exports = router;
