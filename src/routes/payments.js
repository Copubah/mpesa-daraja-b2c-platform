const router = require('express').Router();
const { randomUUID } = require('node:crypto');
const { z } = require('zod');
const db = require('../config/db');
const daraja = require('../services/daraja');
const { normalizeKenyanPhone } = require('../utils/phone');
const apiKey = require('../middleware/apiKey');

router.use(apiKey);

const paymentSchema = z.object({
  phoneNumber: z.string().min(9).max(16),
  amount: z.number().int().positive().max(250000),
  remarks: z.string().trim().min(1).max(100),
  occasion: z.string().trim().max(100).optional()
}).strict();

router.post('/', async (req, res, next) => {
  const parsed = paymentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Validation failed', details: parsed.error.flatten() });
  const idempotencyKey = req.get('idempotency-key');
  if (!idempotencyKey || idempotencyKey.length > 128 || !/^[\x21-\x7E]+$/.test(idempotencyKey)) {
    return res.status(400).json({ error: 'A printable unique Idempotency-Key header (max 128 characters) is required' });
  }
  let phoneNumber;
  try { phoneNumber = normalizeKenyanPhone(parsed.data.phoneNumber); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  let transaction;
  try {
    const id = randomUUID();
    const inserted = await db.query(
      `INSERT INTO transactions
       (id,idempotency_key,phone_number,amount,command_id,remarks,occasion,status,request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING_SUBMISSION',$8)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [id, idempotencyKey, phoneNumber, parsed.data.amount, process.env.MPESA_COMMAND_ID || 'BusinessPayment', parsed.data.remarks, parsed.data.occasion || null, req.id]
    );
    if (!inserted.rowCount) {
      const existing = await db.query('SELECT * FROM transactions WHERE idempotency_key=$1', [idempotencyKey]);
      transaction = existing.rows[0];
      const sameIntent = transaction.phone_number === phoneNumber && Number(transaction.amount) === parsed.data.amount &&
        transaction.remarks === parsed.data.remarks && (transaction.occasion || '') === (parsed.data.occasion || '');
      if (!sameIntent) return res.status(409).json({ error: 'Idempotency-Key has already been used for a different payment' });
      return res.status(200).json({ message: 'Idempotent request: existing transaction returned', transaction });
    }
    transaction = inserted.rows[0];
  } catch (error) { return next(error); }

  let result;
  try {
    result = await daraja.submitB2CPayment({
      phoneNumber, amount: parsed.data.amount, remarks: parsed.data.remarks, occasion: parsed.data.occasion
    });
  } catch (error) {
    const uncertain = error.paymentSubmissionStarted ? (error.uncertain ?? !error.response) : false;
    const configurationError = error.code === 'DARAJA_CONFIGURATION';
    let updated;
    try {
      updated = await db.query(
        `UPDATE transactions SET status=$2, result_description=$3, updated_at=NOW()
         WHERE id=$1 AND status='PENDING_SUBMISSION' RETURNING *`,
        [transaction.id, uncertain ? 'UNKNOWN' : 'FAILED', uncertain ? 'Submission outcome uncertain; reconcile before any new payment' : String(error.message).slice(0, 500)]
      );
    } catch (dbError) { return next(dbError); }
    return res.status(uncertain ? 202 : configurationError ? 503 : 502).json({
      message: uncertain ? 'Submission outcome is uncertain. Do not submit a new payment until reconciled.' :
        configurationError ? 'Daraja payment service is not fully configured' : 'Safaricom rejected the payment request',
      transaction: updated.rows[0] || transaction,
      darajaError: error.response?.data ? { status: error.status, message: String(error.message).slice(0, 300) } :
        configurationError ? { code: error.code, message: String(error.message).slice(0, 300) } : undefined
    });
  }

  // From this point Daraja returned an HTTP response. If persistence fails, leave the row
  // pending for reconciliation instead of misreporting a confirmed rejection.
  const ack = result.response;
  const accepted = Boolean(ack.OriginatorConversationID || ack.ConversationID) &&
    (ack.ResponseCode == null || String(ack.ResponseCode) === '0');
  if (!accepted) {
    try {
      const updated = await db.query(
        `UPDATE transactions SET status='FAILED', result_description=$2, request_payload=$3, updated_at=NOW()
         WHERE id=$1 AND status='PENDING_SUBMISSION' RETURNING *`,
        [transaction.id, String(ack.ResponseDescription || 'Daraja acknowledgement was incomplete').slice(0, 500), JSON.stringify(result.request)]
      );
      return res.status(502).json({ error: 'Safaricom did not acknowledge the request', transaction: updated.rows[0] || transaction });
    } catch (error) { return next(error); }
  }
  try {
    const updated = await db.query(
      `UPDATE transactions SET status='SUBMITTED', conversation_id=$2, originator_conversation_id=$3,
       request_payload=$4, updated_at=NOW() WHERE id=$1 AND status='PENDING_SUBMISSION' RETURNING *`,
      [transaction.id, ack.ConversationID || null, ack.OriginatorConversationID || null, JSON.stringify(result.request)]
    );
    const current = updated.rows[0] || (await db.query('SELECT * FROM transactions WHERE id=$1', [transaction.id])).rows[0];
    return res.status(202).json({ message: ack.ResponseDescription || 'Payment request submitted to Safaricom', transaction: current, daraja: ack });
  } catch (error) { return next(error); }
});

router.get('/:id', async (req, res, next) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return res.status(400).json({ error: 'Invalid transaction ID' });
  }
  try {
    const result = await db.query('SELECT * FROM transactions WHERE id=$1', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Transaction not found' });
    res.json({ transaction: result.rows[0] });
  } catch (error) { next(error); }
});

router.get('/', async (req, res, next) => {
  const limit = Number(req.query.limit ?? 20);
  const offset = Number(req.query.offset ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0) {
    return res.status(400).json({ error: 'limit must be 1-100 and offset a non-negative integer' });
  }
  try {
    const result = await db.query('SELECT * FROM transactions ORDER BY created_at DESC LIMIT $1 OFFSET $2', [limit, offset]);
    res.json({ transactions: result.rows, limit, offset });
  } catch (error) { next(error); }
});

module.exports = router;
