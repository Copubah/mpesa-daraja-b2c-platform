CREATE OR REPLACE FUNCTION enforce_transaction_status_transition() RETURNS TRIGGER AS $$
DECLARE allowed BOOLEAN := FALSE;
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF OLD.status IN ('SUCCESS','FAILED') THEN
    RAISE EXCEPTION 'terminal transaction status cannot change from %', OLD.status USING ERRCODE='23514';
  END IF;
  IF OLD.status = 'PENDING_SUBMISSION' THEN
    allowed := NEW.status IN ('SUBMITTED','SUCCESS','FAILED','UNKNOWN','REQUIRES_RECONCILIATION');
  ELSIF OLD.status = 'SUBMITTED' THEN
    allowed := NEW.status IN ('SUCCESS','FAILED','UNKNOWN','REQUIRES_RECONCILIATION');
  ELSIF OLD.status IN ('UNKNOWN','REQUIRES_RECONCILIATION') THEN
    allowed := NEW.status IN ('SUCCESS','FAILED','REQUIRES_RECONCILIATION');
  END IF;
  IF NOT allowed THEN
    RAISE EXCEPTION 'invalid transaction status transition from % to %', OLD.status, NEW.status USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
