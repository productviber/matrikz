-- Stop emailing the addresses that have never accepted anything.
--
-- 1,403 addresses have a bounce against them, but only the ones the provider
-- still listed reached the suppression list: 416 were still free to be emailed
-- again, and when they were, 2,248 of 2,262 bounced a second time.
--
-- Only those that have never taken delivery are suppressed here. 303 of the
-- 1,403 have accepted mail at some point, so their bounce was a full mailbox or
-- a greylisting, not an address that does not exist, and some of them are
-- customers who still need their receipts. The provider's own feedback handles
-- those: a hard bounce suppresses on the spot, a soft bounce after three.
INSERT OR IGNORE INTO suppression_list (email, reason, source, metadata)
SELECT lower(contact_email), 'hard_bounce', 'admin',
       json_object('via', 'migration_0028', 'evidence', 'bounced, never delivered')
  FROM email_sends
 WHERE contact_email IS NOT NULL
   AND trim(contact_email) <> ''
 GROUP BY lower(contact_email)
HAVING MAX(bounced_at IS NOT NULL) = 1
   AND MAX(delivered_at IS NOT NULL) = 0
   AND MAX(opened_at IS NOT NULL) = 0;

-- Nothing further is owed to those addresses. Cancelled, not failed: a failure
-- is counted as a bounce by the reputation report, and these never left.
UPDATE email_sends
   SET status = 'cancelled', error = 'bounced_before'
 WHERE status = 'scheduled'
   AND lower(contact_email) IN (SELECT email FROM suppression_list);
