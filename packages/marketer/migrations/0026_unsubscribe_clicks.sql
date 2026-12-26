-- A click on Unsubscribe is someone leaving, or a security check, not interest.
ALTER TABLE email_sends ADD COLUMN unsubscribe_clicked_at INTEGER;

-- Until now Unsubscribe was the only link in the cold emails: the report's address
-- was plain text. So every click recorded on them belongs in the new column.
UPDATE email_sends
   SET unsubscribe_clicked_at = clicked_at, clicked_at = NULL, click_count = 0
 WHERE clicked_at IS NOT NULL
   AND sequence_id IN (SELECT id FROM email_sequences WHERE brand = 'visibility' AND trigger_event LIKE 'outbound.%');
