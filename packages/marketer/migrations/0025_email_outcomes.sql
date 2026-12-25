-- What became of each email after it left: whether it arrived or was refused.
-- Opens, clicks and replies already have columns.
ALTER TABLE email_sends ADD COLUMN delivered_at INTEGER;
ALTER TABLE email_sends ADD COLUMN bounced_at INTEGER;

-- From May to December 2026 a second worker shared this queue. It sent each email,
-- then failed to record it because the message_id column (0022) did not exist yet,
-- so emails that people received are marked "failed". The exact time was lost; the
-- time they were due is the closest there is. The error text stays, as a record.
UPDATE email_sends
   SET status = 'sent', sent_at = COALESCE(sent_at, scheduled_at)
 WHERE status = 'failed' AND error LIKE '%no such column: message_id%';
