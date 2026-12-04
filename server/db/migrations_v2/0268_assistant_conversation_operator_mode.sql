-- NULL retains the original operator. Only an explicitly admitted INSERT sets a pin.
ALTER TABLE ai_conversations ADD COLUMN operator_mode text
  CHECK (operator_mode IS NULL OR operator_mode = 'model_driven_v1');
--> statement-breakpoint
ALTER TABLE ai_messages ADD COLUMN operator_evidence jsonb;
