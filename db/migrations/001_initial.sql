CREATE TABLE IF NOT EXISTS transactions (
  id UUID PRIMARY KEY,
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  phone_number VARCHAR(12) NOT NULL,
  amount NUMERIC(12,0) NOT NULL CHECK (amount > 0),
  command_id VARCHAR(40) NOT NULL,
  remarks VARCHAR(100) NOT NULL,
  occasion VARCHAR(100),
  status VARCHAR(32) NOT NULL DEFAULT 'PENDING_SUBMISSION',
  conversation_id VARCHAR(100),
  originator_conversation_id VARCHAR(100),
  mpesa_receipt_number VARCHAR(100),
  result_code VARCHAR(30),
  result_description TEXT,
  request_payload JSONB,
  result_payload JSONB,
  timeout_payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS callback_events (
  id BIGSERIAL PRIMARY KEY,
  transaction_id UUID REFERENCES transactions(id),
  event_type VARCHAR(40) NOT NULL,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_transactions_created_at ON transactions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_transactions_conversation_id ON transactions(conversation_id);
CREATE INDEX IF NOT EXISTS idx_transactions_originator_id ON transactions(originator_conversation_id);
CREATE INDEX IF NOT EXISTS idx_callback_events_transaction_received ON callback_events(transaction_id, received_at DESC);
