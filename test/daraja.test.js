const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1/test';
process.env.API_KEY ||= 'test-api-key';
process.env.MPESA_ENV = 'sandbox';
process.env.MPESA_CONSUMER_KEY = 'test-consumer-key';
process.env.MPESA_CONSUMER_SECRET = 'test-consumer-secret';
process.env.MPESA_SHORTCODE = '600000';
process.env.MPESA_INITIATOR_NAME = 'test-initiator';
process.env.MPESA_SECURITY_CREDENTIAL = 'encrypted-test-credential';
process.env.MPESA_COMMAND_ID = 'BusinessPayment';
process.env.MPESA_TIMEOUT_URL = 'https://callbacks.invalid/timeout';
process.env.MPESA_RESULT_URL = 'https://callbacks.invalid/result';
process.env.MPESA_STATUS_TIMEOUT_URL = 'https://callbacks.invalid/status-timeout';
process.env.MPESA_STATUS_RESULT_URL = 'https://callbacks.invalid/status-result';

const daraja = require('../src/services/daraja');

test('OAuth token is cached across requests', async () => {
  const previous = axios.get;
  let calls = 0;
  axios.get = async (url, options) => {
    calls += 1;
    assert.match(url, /sandbox\.safaricom\.co\.ke\/oauth\/v1\/generate$/);
    assert.equal(options.params.grant_type, 'client_credentials');
    return { data: { access_token: 'mock-access-token', expires_in: '3599' } };
  };
  try {
    daraja.resetTokenCache();
    const [first, second] = await Promise.all([daraja.getAccessToken(), daraja.getAccessToken()]);
    assert.equal(first, 'mock-access-token');
    assert.equal(second, 'mock-access-token');
    assert.equal(await daraja.getAccessToken(), 'mock-access-token');
    assert.equal(calls, 1);
  } finally { axios.get = previous; daraja.resetTokenCache(); }
});

test('OAuth token is refreshed when within the expiry safety window', async () => {
  const previous = axios.get;
  let calls = 0;
  axios.get = async () => ({ data: { access_token: `short-token-${++calls}`, expires_in: '1' } });
  try {
    daraja.resetTokenCache();
    assert.equal(await daraja.getAccessToken(), 'short-token-1');
    assert.equal(await daraja.getAccessToken(), 'short-token-2');
    assert.equal(calls, 2);
  } finally { axios.get = previous; daraja.resetTokenCache(); }
});

test('B2C request uses expected endpoint and never returns raw credential', async () => {
  const oldGet = axios.get;
  const oldPost = axios.post;
  let sent;
  axios.get = async () => ({ data: { access_token: 'mock-access-token', expires_in: '3599' } });
  axios.post = async (url, payload) => {
    sent = { url, payload };
    return { data: { ResponseCode: '0', ConversationID: 'conversation-1', OriginatorConversationID: 'originator-1' } };
  };
  try {
    daraja.resetTokenCache();
    const result = await daraja.submitB2CPayment({ phoneNumber: '254712345678', amount: 10, remarks: 'test', occasion: '' });
    assert.match(sent.url, /\/mpesa\/b2c\/v1\/paymentrequest$/);
    assert.equal(sent.payload.Amount, 10);
    assert.equal(sent.payload.PartyB, '254712345678');
    assert.equal(result.request.SecurityCredential, '[REDACTED]');
    assert.equal(result.response.OriginatorConversationID, 'originator-1');
  } finally { axios.get = oldGet; axios.post = oldPost; daraja.resetTokenCache(); }
});

test('auxiliary Daraja operations construct expected routes and payload names', async () => {
  const oldGet = axios.get;
  const oldPost = axios.post;
  const sent = [];
  axios.get = async () => ({ data: { access_token: 'mock-access-token', expires_in: '3599' } });
  axios.post = async (url, payload) => { sent.push({ url, payload }); return { data: { ResponseCode: '0', ConversationID: 'c', OriginatorConversationID: `o${sent.length}` } }; };
  try {
    daraja.resetTokenCache();
    await daraja.queryAccountBalance();
    await daraja.queryTransactionStatus({ transactionId: 'QX123ABC' });
    await daraja.requestReversal({ transactionId: 'QX123ABC', amount: 10, receiverParty: '600000', receiverIdentifierType: '4' });
    assert.match(sent[0].url, /\/mpesa\/accountbalance\/v1\/query$/);
    assert.match(sent[1].url, /\/mpesa\/transactionstatus\/v1\/query$/);
    assert.equal(sent[1].payload.TransactionID, 'QX123ABC');
    assert.match(sent[2].url, /\/mpesa\/reversal\/v1\/request$/);
    assert.equal(sent[2].payload.RecieverIdentifierType, '4');
    for (const request of sent) assert.equal(request.payload.SecurityCredential, 'encrypted-test-credential');
  } finally { axios.get = oldGet; axios.post = oldPost; daraja.resetTokenCache(); }
});

test('uncertain Daraja errors are classified without exposing credentials', async () => {
  const oldGet = axios.get;
  axios.get = async () => { const error = new Error('socket timeout'); error.code = 'ETIMEDOUT'; error.isAxiosError = true; throw error; };
  try {
    daraja.resetTokenCache();
    await assert.rejects(daraja.getAccessToken(), (error) => error.uncertain === true && !error.message.includes('test-consumer-secret'));
  } finally { axios.get = oldGet; daraja.resetTokenCache(); }
});

test('Daraja application-level rejection in HTTP 200 is a definite error', async () => {
  const oldGet = axios.get;
  const oldPost = axios.post;
  axios.get = async () => ({ data: { access_token: 'mock-access-token', expires_in: '3599' } });
  axios.post = async () => ({ status: 200, data: { ResponseCode: '1', ResponseDescription: 'Rejected' } });
  try {
    daraja.resetTokenCache();
    await assert.rejects(daraja.queryAccountBalance(), (error) => error.uncertain === false && error.message === 'Rejected');
  } finally { axios.get = oldGet; axios.post = oldPost; daraja.resetTokenCache(); }
});
