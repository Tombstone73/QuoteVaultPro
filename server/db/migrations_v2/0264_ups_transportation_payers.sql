CREATE TABLE ups_transportation_payers (
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  order_id varchar UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  shipment_id varchar UNIQUE REFERENCES shipments(id) ON DELETE CASCADE,
  encrypted_payer text,
  CHECK (num_nonnulls(order_id, shipment_id) = 1),
  CHECK (shipment_id IS NOT NULL OR encrypted_payer IS NOT NULL)
);
