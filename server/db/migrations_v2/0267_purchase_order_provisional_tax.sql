ALTER TABLE purchase_orders
  ADD COLUMN expected_tax_provisional boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT purchase_orders_provisional_tax_zero CHECK (NOT expected_tax_provisional OR tax_total = 0);
