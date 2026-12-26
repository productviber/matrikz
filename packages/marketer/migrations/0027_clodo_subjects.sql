-- The product is called Clodo on its pages, so its emails say the same.
UPDATE email_steps
   SET subject = replace(subject, 'Welcome to Visibility', 'Welcome to Clodo')
 WHERE subject LIKE 'Welcome to Visibility%'
   AND sequence_id IN (SELECT id FROM email_sequences WHERE brand = 'visibility');
