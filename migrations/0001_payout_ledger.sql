-- One row per settlement (channel:id). The primary key is what makes claiming atomic.
CREATE TABLE IF NOT EXISTS payout_ledger (
  key     TEXT PRIMARY KEY,
  status  TEXT NOT NULL CHECK (status IN ('pending', 'posted')),
  at      TEXT NOT NULL,
  xero_id TEXT
);
