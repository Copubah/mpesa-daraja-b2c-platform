ALTER TABLE transactions ALTER COLUMN amount TYPE NUMERIC(12,0) USING amount::NUMERIC(12,0);
ALTER TABLE transactions ALTER COLUMN status TYPE VARCHAR(32);
ALTER TABLE callback_events ALTER COLUMN event_type TYPE VARCHAR(40);
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_status_check;
ALTER TABLE transactions ADD CONSTRAINT transactions_status_check CHECK (status IN (
  'PENDING_SUBMISSION', 'SUBMITTED', 'SUCCESS', 'FAILED', 'UNKNOWN', 'REQUIRES_RECONCILIATION'
));

CREATE TABLE IF NOT EXISTS reconciliation_attempts (
  id UUID PRIMARY KEY,
  transaction_id UUID NOT NULL REFERENCES transactions(id),
  request_id UUID,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  status VARCHAR(24) NOT NULL CHECK (status IN ('STARTED','SUBMITTED','COMPLETED','FAILED','TIMED_OUT')),
  transaction_identifier VARCHAR(100) NOT NULL,
  conversation_id VARCHAR(100),
  originator_conversation_id VARCHAR(100),
  response_payload JSONB,
  callback_payload JSONB,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(transaction_id, attempt_number)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_reconciliation_originator
  ON reconciliation_attempts(originator_conversation_id) WHERE originator_conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_reconciliation_pending
  ON transactions(status, updated_at) WHERE status IN ('PENDING_SUBMISSION','SUBMITTED','UNKNOWN','REQUIRES_RECONCILIATION');
CREATE INDEX IF NOT EXISTS idx_reconciliation_attempt_tx
  ON reconciliation_attempts(transaction_id, created_at DESC);

CREATE TABLE IF NOT EXISTS operator_actions (
  id UUID PRIMARY KEY,
  action_type VARCHAR(40) NOT NULL,
  transaction_id UUID REFERENCES transactions(id),
  request_id UUID,
  request_payload JSONB NOT NULL,
  response_payload JSONB,
  callback_payload JSONB,
  conversation_id VARCHAR(100),
  originator_conversation_id VARCHAR(100),
  callback_received_at TIMESTAMPTZ,
  outcome VARCHAR(24) NOT NULL CHECK (outcome IN ('STARTED','ACCEPTED','FAILED','UNCERTAIN')),
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_operator_actions_created ON operator_actions(created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_operator_actions_originator
  ON operator_actions(originator_conversation_id) WHERE originator_conversation_id IS NOT NULL;

CREATE OR REPLACE FUNCTION enforce_transaction_status_transition() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF OLD.status IN ('SUCCESS','FAILED') THEN
    RAISE EXCEPTION 'terminal transaction status cannot change from %', OLD.status USING ERRCODE='23514';
  END IF;
  IF NEW.status NOT IN ('SUBMITTED','SUCCESS','FAILED','UNKNOWN','REQUIRES_RECONCILIATION') THEN
    RAISE EXCEPTION 'invalid transaction status transition from % to %', OLD.status, NEW.status USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS transactions_status_transition ON transactions;
CREATE TRIGGER transactions_status_transition BEFORE UPDATE OF status ON transactions
FOR EACH ROW EXECUTE FUNCTION enforce_transaction_status_transition();
