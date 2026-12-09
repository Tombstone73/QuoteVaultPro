CREATE TABLE eps_merchant_currency_evidence (
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('test','live')),
  merchant_fingerprint char(64) NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  source text NOT NULL CHECK (source IN ('merchant_portal','processor_statement','processor_confirmation')),
  verified_by varchar NOT NULL REFERENCES users(id),
  verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,mode,merchant_fingerprint,revision)
);

-- Counts only. Inventory can be collected before checkout cutover without reading credentials.
CREATE VIEW eps_currency_rollout_coverage AS
SELECT count(*) AS required_mappings, count(*) FILTER (WHERE matched.ok IS NULL) AS missing_mappings,
  count(*) FILTER (WHERE s.eps_enabled AND s.eps_mode=m.mode AND matched.ok IS NULL) AS active_missing
FROM organization_payment_settings s
CROSS JOIN LATERAL (VALUES ('test',s.eps_test_account_number),('live',s.eps_live_account_number)) m(mode,account)
LEFT JOIN LATERAL (SELECT true AS ok FROM eps_merchant_currency_evidence e WHERE e.organization_id=s.organization_id AND e.mode=m.mode
  AND e.merchant_fingerprint=encode(sha256(convert_to(trim(m.account),'UTF8')),'hex') LIMIT 1) matched ON true
WHERE nullif(trim(m.account),'') IS NOT NULL;
