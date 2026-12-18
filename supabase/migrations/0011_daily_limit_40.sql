-- WhatsApp kept unlinking branch numbers in the middle of a batch, after about
-- 55 to 75 messages in a day (November-December 2026). Start well below that;
-- a branch can still raise its own limit on the Settings page.
alter table branches alter column daily_limit set default 40;
update branches set daily_limit = 40 where daily_limit > 40;
