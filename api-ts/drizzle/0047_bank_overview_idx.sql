CREATE INDEX IF NOT EXISTS "ix_bank_remittances_awaiting_claim" ON "bank_remittances" ("claim_expires_at") WHERE "status" = 'awaiting_claim';
