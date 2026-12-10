ALTER TABLE transactions ADD COLUMN IF NOT EXISTS request_id UUID;
ALTER TABLE callback_events ADD COLUMN IF NOT EXISTS request_id UUID;
CREATE INDEX IF NOT EXISTS idx_transactions_request_id ON transactions(request_id);
CREATE INDEX IF NOT EXISTS idx_callback_events_request_id ON callback_events(request_id);
