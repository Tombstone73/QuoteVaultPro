ALTER TABLE outbound_notifications DROP CONSTRAINT outbound_notifications_related_type_chk,
  ADD CONSTRAINT outbound_notifications_related_type_chk CHECK (related_type IN
  ('PICKUP_TICKET','staff_invitation','staff_password_reset','order_email','email_test','invoice_reminder'));
CREATE UNIQUE INDEX outbound_notifications_open_invoice_reminder ON outbound_notifications
  (organization_id,related_id) WHERE related_type='invoice_reminder' AND status IN ('PENDING','CLAIMED','SENDING','UNCERTAIN');
