const axios = require('axios');
const env = require('../config/env');

let cachedToken = null;
let tokenExpiresAt = 0;
let tokenRequest = null;

function requireValues(values, operation) {
  const missing = Object.entries(values).filter(([, value]) => !value || /^replace_|^YOUR_/i.test(String(value))).map(([key]) => key);
  if (missing.length) {
    const error = new Error(`Missing ${operation} configuration: ${missing.join(', ')}`);
    error.code = 'DARAJA_CONFIGURATION';
    error.uncertain = false;
    throw error;
  }
}

function assertOAuthConfigured() {
  requireValues({
    MPESA_CONSUMER_KEY: env.mpesa.consumerKey,
    MPESA_CONSUMER_SECRET: env.mpesa.consumerSecret
  }, 'Daraja OAuth');
}

function assertInitiatorConfigured(callbacks = false) {
  requireValues({
    MPESA_SHORTCODE: env.mpesa.shortcode,
    MPESA_INITIATOR_NAME: env.mpesa.initiatorName,
    MPESA_SECURITY_CREDENTIAL: env.mpesa.securityCredential
  }, 'Daraja initiator');
  if (callbacks) requireValues({
    MPESA_TIMEOUT_URL: env.mpesa.timeoutUrl,
    MPESA_RESULT_URL: env.mpesa.resultUrl
  }, 'Daraja callback');
}

async function getAccessToken() {
  assertOAuthConfigured();
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
  if (tokenRequest) return tokenRequest;
  const credentials = Buffer.from(`${env.mpesa.consumerKey}:${env.mpesa.consumerSecret}`).toString('base64');
  tokenRequest = axios.get(`${env.mpesa.baseUrl}/oauth/v1/generate`, {
    params: { grant_type: 'client_credentials' },
    headers: { Authorization: `Basic ${credentials}` },
    timeout: env.mpesa.httpTimeoutMs
  }).then((response) => {
    const token = response.data?.access_token;
    if (typeof token !== 'string' || !token) throw new Error('Daraja did not return an access token');
    const lifetime = Number(response.data.expires_in || 3599);
    cachedToken = token;
    tokenExpiresAt = Date.now() + Math.max(0, lifetime - 60) * 1000;
    return token;
  }).catch((error) => {
    if (error.response || error.code || error.isAxiosError) throw safeAxiosError(error);
    throw error;
  }).finally(() => { tokenRequest = null; });
  return tokenRequest;
}

async function post(path, payload, token) {
  return axios.post(`${env.mpesa.baseUrl}${path}`, payload, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    timeout: env.mpesa.httpTimeoutMs
  });
}

function safeAxiosError(error) {
  const body = error.response?.data;
  const message = body?.errorMessage || body?.ResponseDescription || body?.error_description || error.message || 'Daraja request failed';
  const safe = new Error(String(message).slice(0, 500));
  safe.code = error.code;
  safe.status = error.response?.status;
  safe.response = error.response ? { status: error.response.status, data: body } : undefined;
  safe.uncertain = !error.response;
  return safe;
}

async function call(path, payload) {
  const token = await getAccessToken();
  try {
    const response = await post(path, payload, token);
    if (!response.data || typeof response.data !== 'object') throw new Error('Daraja returned a malformed response');
    if (response.data.ResponseCode != null && String(response.data.ResponseCode) !== '0') {
      const error = new Error(response.data.ResponseDescription || 'Daraja rejected the request');
      error.response = { status: response.status, data: response.data };
      throw error;
    }
    return response.data;
  } catch (error) {
    const safe = error.response?.data || error.response || error.code || error.isAxiosError ? safeAxiosError(error) : error;
    safe.operationRequestStarted = true;
    throw safe;
  }
}

function buildB2CPayload({ phoneNumber, amount, remarks, occasion }) {
  assertInitiatorConfigured(true);
  return {
    InitiatorName: env.mpesa.initiatorName,
    SecurityCredential: env.mpesa.securityCredential,
    CommandID: env.mpesa.commandId,
    Amount: Number(amount),
    PartyA: env.mpesa.shortcode,
    PartyB: phoneNumber,
    Remarks: remarks,
    QueueTimeOutURL: env.mpesa.timeoutUrl,
    ResultURL: env.mpesa.resultUrl,
    Occasion: occasion || ''
  };
}

async function submitB2CPayment(input) {
  const payload = buildB2CPayload(input);
  // Authentication failures happen before the payout request and are not ambiguous payment outcomes.
  const token = await getAccessToken();
  let response;
  try {
    response = await post('/mpesa/b2c/v1/paymentrequest', payload, token);
    if (!response.data || typeof response.data !== 'object') throw new Error('Daraja returned a malformed response');
    response = response.data;
  } catch (error) {
    const safe = error.response || error.code || error.isAxiosError ? safeAxiosError(error) : error;
    safe.paymentSubmissionStarted = true;
    throw safe;
  }
  // Never persist or return the SecurityCredential.
  const safeRequest = { ...payload, SecurityCredential: '[REDACTED]' };
  return { request: safeRequest, response };
}

function buildAccountBalancePayload() {
  assertInitiatorConfigured(true);
  return {
    Initiator: env.mpesa.initiatorName,
    SecurityCredential: env.mpesa.securityCredential,
    CommandID: 'AccountBalance',
    PartyA: env.mpesa.shortcode,
    IdentifierType: env.mpesa.accountBalanceIdentifierType,
    Remarks: 'Account balance query',
    QueueTimeOutURL: env.mpesa.timeoutUrl,
    ResultURL: env.mpesa.resultUrl
  };
}

async function queryAccountBalance() {
  return call('/mpesa/accountbalance/v1/query', buildAccountBalancePayload());
}

function buildTransactionStatusPayload({ transactionId, remarks = 'Transaction status query', occasion = '' }) {
  assertInitiatorConfigured(true);
  requireValues({ TransactionID: transactionId }, 'Transaction Status');
  return {
    Initiator: env.mpesa.initiatorName,
    SecurityCredential: env.mpesa.securityCredential,
    CommandID: 'TransactionStatusQuery',
    TransactionID: transactionId,
    PartyA: env.mpesa.shortcode,
    IdentifierType: env.mpesa.transactionIdentifierType,
    ResultURL: env.mpesa.statusResultUrl,
    QueueTimeOutURL: env.mpesa.statusTimeoutUrl,
    Remarks: remarks,
    Occasion: occasion
  };
}

async function queryTransactionStatus(input) {
  return call('/mpesa/transactionstatus/v1/query', buildTransactionStatusPayload(input));
}

function buildReversalPayload({ transactionId, amount, receiverParty, receiverIdentifierType, remarks = 'Transaction reversal', occasion = '' }) {
  assertInitiatorConfigured(true);
  requireValues({ TransactionID: transactionId, Amount: amount, ReceiverParty: receiverParty, ReceiverIdentifierType: receiverIdentifierType }, 'Reversal');
  return {
    Initiator: env.mpesa.initiatorName,
    SecurityCredential: env.mpesa.securityCredential,
    CommandID: 'TransactionReversal',
    TransactionID: transactionId,
    Amount: Number(amount),
    ReceiverParty: receiverParty,
    RecieverIdentifierType: String(receiverIdentifierType),
    ResultURL: env.mpesa.resultUrl,
    QueueTimeOutURL: env.mpesa.timeoutUrl,
    Remarks: remarks,
    Occasion: occasion
  };
}

async function requestReversal(input) {
  return call('/mpesa/reversal/v1/request', buildReversalPayload(input));
}

function resetTokenCache() {
  cachedToken = null;
  tokenExpiresAt = 0;
  tokenRequest = null;
}

module.exports = {
  getAccessToken,
  submitB2CPayment,
  queryAccountBalance,
  queryTransactionStatus,
  requestReversal,
  buildB2CPayload,
  buildAccountBalancePayload,
  buildTransactionStatusPayload,
  buildReversalPayload,
  resetTokenCache
};
