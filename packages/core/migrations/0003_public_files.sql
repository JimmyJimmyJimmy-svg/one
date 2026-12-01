-- 0003: public files (site/email images) + notification grouping.
alter table one.files add column if not exists is_public boolean not null default false;
alter table one.notifications add column if not exists group_key text;
