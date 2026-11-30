-- Rework e-mail: CC list and embedded images.
-- Created: 2026-11-30
-- Purpose:
-- 1. Record who was copied on a rework mail. Every "Via email" rework now CCs
--    the Master Data team (active MDM_MATERIAL users) plus the fixed addresses
--    in REWORK_EMAIL_CC, and the thread should show that, not just the To.
-- 2. Record the images embedded in the mail, so View Rework can show the same
--    pictures the approver received.
--
-- Both columns are additive and optional. Until this runs, the sender falls back
-- to the original INSERT (the mail still goes out with its CC and images, only
-- the record of them is missing) and the thread read returns neither field.

BEGIN;

ALTER TABLE public.mat_rework_email
    ADD COLUMN IF NOT EXISTS cc_emails text NULL,
    ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]'::jsonb;

COMMENT ON COLUMN public.mat_rework_email.cc_emails IS
    'Comma-separated addresses copied on the mail at send time (Master Data team + REWORK_EMAIL_CC). NULL when nobody was copied.';
COMMENT ON COLUMN public.mat_rework_email.attachments IS
    'Images embedded in the mail: [{name, path}], path relative to backend/public (attachments/comments/<date>/<file>), served by GET /material/file/<path>.';

COMMIT;
