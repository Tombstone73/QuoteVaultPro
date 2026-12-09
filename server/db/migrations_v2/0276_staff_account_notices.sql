-- Pickup notifications keep their existing state machine. Staff notices are
-- non-secret, email-only messages, with a durable single-submission fence.
ALTER TABLE outbound_notifications
  DROP CONSTRAINT IF EXISTS outbound_notifications_related_type_chk,
  DROP CONSTRAINT IF EXISTS outbound_notifications_status_chk,
  ADD CONSTRAINT outbound_notifications_related_type_chk
    CHECK (related_type IN ('PICKUP_TICKET','staff_invitation','staff_password_reset')),
  ADD CONSTRAINT outbound_notifications_status_chk CHECK (
    (related_type='PICKUP_TICKET' AND status IN ('PENDING','SENT','FAILED')) OR
    (related_type IN ('staff_invitation','staff_password_reset') AND channel='email' AND
     status IN ('PENDING','CLAIMED','SENDING','SENT','STALE','UNCERTAIN')));
