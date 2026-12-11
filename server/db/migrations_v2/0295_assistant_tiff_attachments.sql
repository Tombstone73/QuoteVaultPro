-- Permit TIFF originals in the existing authorized chat attachment path.
ALTER TABLE public.ai_message_attachments
  DROP CONSTRAINT ai_message_attachments_mime_ck,
  ADD CONSTRAINT ai_message_attachments_mime_ck CHECK (mime_type IN (
    'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/tiff',
    'application/pdf', 'text/csv', 'text/tab-separated-values',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'text/plain'
  ));
