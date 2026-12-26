-- One cold email that says what we found on the prospect's home page. No follow-ups.
-- Off until someone switches it on, and it also needs POSTAL_ADDRESS to be set.
INSERT INTO email_sequences (name, trigger_event, description, is_active)
VALUES ('Site Findings', 'outbound.site_findings', 'One cold email listing up to three things we found on the home page.', 0);

INSERT INTO email_steps (sequence_id, step_order, subject, template_key, delay_seconds)
SELECT id, 1, '{{companyName}}: {{mainFinding}}', 'site-findings', 0
  FROM email_sequences
 WHERE trigger_event = 'outbound.site_findings';
