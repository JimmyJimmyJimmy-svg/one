-- 0012 (W3 core, "no live calls in the regular suite"): a test run says whether it may make
-- live AI calls. While only non-live runs are open, AI calls behave as on a server without an AI key (the path
-- non-live specs already expect locally); a live run (ONE_AI_LIVE) allows real calls within the tests' share.
alter table one.ai_test_runs add column if not exists live boolean not null default false;
