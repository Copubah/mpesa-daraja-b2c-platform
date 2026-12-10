const required = ['DATABASE_URL', 'API_KEY'];
for (const name of required) {
  if (!process.env[name]) throw new Error(`Missing required environment variable: ${name}`);
}

const mpesaEnv = process.env.MPESA_ENV || 'sandbox';
if (!['sandbox', 'production'].includes(mpesaEnv)) {
  throw new Error('MPESA_ENV must be sandbox or production');
}
const nodeEnv = process.env.NODE_ENV || 'development';
if (nodeEnv === 'production') {
  if (!process.env.API_KEY || process.env.API_KEY.length < 32 || process.env.API_KEY.startsWith('replace_')) {
    throw new Error('Production API_KEY must be a non-placeholder secret of at least 32 characters');
  }
  if (process.env.OPERATOR_API_KEY && process.env.OPERATOR_API_KEY === process.env.API_KEY) {
    throw new Error('OPERATOR_API_KEY must differ from API_KEY');
  }
}

module.exports = {
  port: Number(process.env.PORT || 3000),
  nodeEnv,
  databaseUrl: process.env.DATABASE_URL,
  apiKey: process.env.API_KEY,
  operatorApiKey: process.env.OPERATOR_API_KEY,
  pendingReconciliationMinutes: Number(process.env.PENDING_RECONCILIATION_MINUTES || 5),
  reconciliationIntervalMs: Number(process.env.RECONCILIATION_INTERVAL_MS || 60000),
  reconciliationBatchSize: Number(process.env.RECONCILIATION_BATCH_SIZE || 50),
  mpesa: {
    environment: mpesaEnv,
    baseUrl: mpesaEnv === 'production'
      ? 'https://api.safaricom.co.ke'
      : 'https://sandbox.safaricom.co.ke',
    consumerKey: process.env.MPESA_CONSUMER_KEY,
    consumerSecret: process.env.MPESA_CONSUMER_SECRET,
    shortcode: process.env.MPESA_SHORTCODE,
    initiatorName: process.env.MPESA_INITIATOR_NAME,
    securityCredential: process.env.MPESA_SECURITY_CREDENTIAL,
    commandId: process.env.MPESA_COMMAND_ID || 'BusinessPayment',
    timeoutUrl: process.env.MPESA_TIMEOUT_URL,
    resultUrl: process.env.MPESA_RESULT_URL,
    statusTimeoutUrl: process.env.MPESA_STATUS_TIMEOUT_URL || process.env.MPESA_TIMEOUT_URL,
    statusResultUrl: process.env.MPESA_STATUS_RESULT_URL || process.env.MPESA_RESULT_URL,
    accountBalanceIdentifierType: process.env.MPESA_ACCOUNT_BALANCE_IDENTIFIER_TYPE || '4',
    transactionIdentifierType: process.env.MPESA_TRANSACTION_IDENTIFIER_TYPE || '4',
    httpTimeoutMs: Number(process.env.MPESA_HTTP_TIMEOUT_MS || 15000)
  }
};
