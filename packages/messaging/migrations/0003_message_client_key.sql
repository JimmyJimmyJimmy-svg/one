-- W2 checker 4: a message sent from the browser carries a key chosen by the sender's tab, so a retry or a resend
-- after a page reload (when the first attempt may already have landed) never creates a second copy.
alter table one_messaging.messages add column if not exists client_key text;
create unique index if not exists messages_client_key_uq on one_messaging.messages (workspace_id, author_id, client_key) where client_key is not null;
select one.harden('one_messaging', 'messages');
