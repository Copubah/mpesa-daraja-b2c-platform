const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const healthRoutes = require('./routes/health');
const paymentRoutes = require('./routes/payments');
const callbackRoutes = require('./routes/callbacks');
const reconciliationRoutes = require('./routes/reconciliation');
const requestContext = require('./middleware/requestContext');
const rateLimit = require('./middleware/rateLimit');

const app = express();
app.use(helmet());
app.use(cors({ origin: false, methods: ['GET', 'POST'], allowedHeaders: ['Content-Type', 'x-api-key', 'Idempotency-Key'] }));
app.use(requestContext);
app.use(rateLimit({ windowMs: 60000, max: 120, skip: (req) => req.path.startsWith('/api/v1/mpesa/b2c/') }));
app.use(express.json({ limit: '256kb' }));

app.get('/', (_req, res) => res.json({ service: 'M-Pesa B2C API', version: '1.0.0' }));
app.use('/health', healthRoutes);
app.use('/api/v1/payments', paymentRoutes);
app.use('/api/v1/mpesa/b2c', rateLimit({ windowMs: 60000, max: 600 }), callbackRoutes);
app.use('/api/v1/reconciliation', reconciliationRoutes);

app.use((req, res) => res.status(404).json({ error: 'Route not found' }));
app.use((error, _req, res, _next) => {
  console.error(JSON.stringify({ level: 'error', event: 'request_error', requestId: _req.id, message: error.message }));
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON request body' });
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request body too large' });
  res.status(500).json({ error: 'Internal server error' });
});

module.exports = app;
