-- An existing trust entry alone must never opt a sender out of intake policy.
ALTER TABLE inbound_email_trust_rules
  ADD COLUMN allowed_domain_ignore_id varchar REFERENCES inbound_email_ignore_rules(id) ON DELETE SET NULL;
