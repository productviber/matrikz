-- Migration 0029: Where a brand's unsubscribe link points.
--
-- Until now every email, whatever brand sent it, carried one link:
-- https://visibility.clodo.dev/unsubscribe. That is Visibility's address, and in
-- a brand's email it is a third domain the reader has never dealt with — the
-- sender is one domain, the links in the body another, the way out a third.
-- Mailbox providers read that mismatch as a sign of forgery, and the reader has
-- every reason to agree with them.
--
-- A brand can now say where its own unsubscribe page lives. NULL keeps
-- visibility.clodo.dev, so Visibility and every brand already sending are
-- unchanged. The page itself is this worker's, served wherever its routes say:
-- see the routes block in wrangler.toml.

ALTER TABLE brands ADD COLUMN unsubscribe_base TEXT;
