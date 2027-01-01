-- Migration 0030: How many emails a brand may send in a day.
--
-- Cold outreach has always been paced: a warmup ramp, a per-recipient send
-- window, seconds between sends, and a brake on the bounce rate. All of it hangs
-- off one test — whether the sequence's trigger_event starts with 'outbound.' —
-- so anything else is sent as fast as the cron can push it, four at a time.
--
-- That is right for a welcome email, which one person is waiting for. It is
-- wrong for a brand telling thousands of businesses that a page about them
-- exists: the event is not cold outreach, but the volume is, and the sender is
-- usually new. Until now the only thing pacing such a send was whoever wrote the
-- script that fed it.
--
-- NULL means no limit, so Visibility and its transactional emails are unchanged.
-- Set it on a brand that sends in bulk. Anything over the limit stays scheduled
-- and goes out on a later day, in the order it was queued.

ALTER TABLE brands ADD COLUMN daily_send_limit INTEGER;
