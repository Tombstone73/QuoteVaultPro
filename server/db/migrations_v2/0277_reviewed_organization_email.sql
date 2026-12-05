ALTER TABLE outbound_notifications
  ADD COLUMN reviewed_mail jsonb,
  DROP CONSTRAINT outbound_notifications_related_type_chk,
  DROP CONSTRAINT outbound_notifications_status_chk,
  ADD CONSTRAINT outbound_notifications_related_type_chk CHECK (related_type IN ('PICKUP_TICKET','staff_invitation','staff_password_reset','order_email','email_test')),
  ADD CONSTRAINT outbound_notifications_status_chk CHECK (
    (related_type='PICKUP_TICKET' AND status IN ('PENDING','SENT','FAILED')) OR
    (related_type <> 'PICKUP_TICKET' AND channel='email' AND status IN ('PENDING','CLAIMED','SENDING','SENT','STALE','UNCERTAIN')));
-- A new request key cannot override a submission whose outcome is unknown.
CREATE UNIQUE INDEX outbound_notifications_open_reviewed_mail ON outbound_notifications
  (organization_id,related_type,related_id,lower(to_address)) WHERE related_type IN ('order_email','email_test') AND status IN ('PENDING','CLAIMED','SENDING','UNCERTAIN');
