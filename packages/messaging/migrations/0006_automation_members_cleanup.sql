-- Automations conversations (0004) briefly made the automation's requester a member, which let them read every later
-- delivery. Reads now follow core.agents.manage (requesters see only their own thread), so the only member kept is the
-- agent itself; the automation runner is re-added on its next delivery.
delete from one_messaging.channel_members m using one_messaging.channels c
 where c.id = m.channel_id and c.workspace_id = m.workspace_id and c.automation_agent_id is not null
   and m.principal_id <> c.automation_agent_id;
select one.harden('one_messaging', 'channel_members');
