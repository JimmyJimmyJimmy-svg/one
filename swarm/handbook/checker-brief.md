# How to brief an independent checker

A checker is only as independent as its brief. If the brief tells it what the answer is, it will find that answer
[F-CT-7, SA-3]. If the brief leaves out how to reach the build, it will check the wrong one. This page is the
template for every brief to the `reviewer` role or to a check helper.

## 1. Rules for the brief

- **Frame the question, never the answer.** Say what to check and how to judge it. Do not say what you expect to
  find, and do not summarise your own conclusions.
- **Artifacts, not conclusions.** Give paths, the build id, how to run it, and how to sign in. If you include the
  author's documents (spec, done report, test output), label them "claims to test".
- **Say what is off limits.** A user-level checker does not read the app's source (it judges the product as a user);
  a code checker reads the source read-only. Neither edits anything it checks.
- **Pin the build.** Give the snapshot id and the command that proves it is the one served. If it is not, the
  checker stops and says so.
- **Secrets by path, never by value.** Say where the access code or credential file is and how to load it; say
  "never print it". Configuration files are read for variable names only.
- **Its own data.** The checker creates its own workspaces and accounts with a prefix unique to this check, never
  touches the demo workspace or another check's prefix, and lists what it created for cleanup. Mention sign-in rate
  limits (sign in once per account and reuse the stored session).
- **Spend.** Say whether AI calls are allowed and how many; by default none.
- **Separate concerns.** Function and security in one check, design in another; each notes what it trips over in
  the other's area without grading it. Two checks may run in parallel on the same frozen build with disjoint
  prefixes.
- **Name the defect kinds people miss** for this kind of work (examples below), so the checker looks for them.
- **Fixed report shape and a short final message**, so the results can be compared across rounds and read quickly.
- **Stay in the foreground.** A helper launched in a headless run dies when that run's turn ends; the launching
  session waits for it.

## 2. Defect kinds worth naming

- Undo and teardown on untouched data (archive, restore, disconnect with removal).
- The server refusing what the UI hides (replay the request with a lower role).
- Another workspace's data reachable by id.
- Secrets visible after save, or in logs.
- Raw codes, ids, `undefined`, `NaN`, broken dates or currencies on screen.
- Numbers in sentences that the reader cannot add up from the page.
- For content: the page's own method text being false, the same vendor fact answered differently on two pages,
  screenshots that no longer show what the paragraph says, claims in meta descriptions and table cells.

## 3. Template

```markdown
# Independent <function | design | content | code> check: <area> (<snapshot id>)

You are an independent checker of One, a business web app. You did not build this. Use it like <the user it is for>
and like <a security reviewer | a senior product designer | a fact checker>. Report exactly what you see; do not
soften and do not invent. <Do not read or edit the app's source. | Read the source read-only; edit nothing.>
<Design | function> is checked separately; note what you trip over there, but do not grade it.

## Access (never print secrets)
- URL: $ONE_STAGING_URL (or http://127.0.0.1:<port>; say which you used for timings). Access code: <path>; load it,
  never print it.
- Served build: <snapshot id>. Prove it with: <command>. If it does not match, stop and say so.
- Accounts: create your own; addresses start with `<prefix>-`, e.g. <prefix>-owner-<time>@example.com. You need:
  <workspace A with an owner and a member; workspace B with its own owner>. Do not touch the demo workspace or
  prefixes <other prefixes>. Sign in once per account and reuse the stored session.
- AI calls: <none | at most N, inside a test run>.
- Tools: <Playwright location>. Scratch files in <tmp dir>; cited screenshots to <evidence dir>.
- Read-only access, if any: <database read-only (SELECT only), server logs>.

## Claims (from the team; test them, do not trust them)
- <paths to spec, done report, test output>

## What to check
1. <numbered, concrete, each with how to judge it>
2. ...
Timings: <pages>, median of 5 and all 5 values, against <budget>.

## Report
Write <report path>: <table of item x check with PASS / FAIL / PARTIAL / NOT REACHABLE (+ why)>; findings as
BLOCKER / MAJOR / MINOR with steps, expected, actual, evidence path; timings table; list of workspaces and accounts
you created (slugs and emails, no passwords).
Final message: at most 15 lines: counts per severity, each blocker in one line, the report path.
```

## 4. After the check

- Treat findings as findings to verify, not as authority: open the cited screenshot or rerun the step before
  acting.
- A recheck gets a new brief naming the earlier report and the fixes claimed (as claims), and the changed build id.
- Clean up the checker's workspaces after the round (export first if anything might be needed).
