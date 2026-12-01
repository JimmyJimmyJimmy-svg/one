# Adversarial review (before any done claim)

The author of a change is the worst person to find what is wrong with it: they test what they meant to build. The
adversarial review is a separate session whose job is to **break** the change, the way a careless user, a hostile
user and a pedantic expert would [SA-2b, F-CT-12]. It runs before a result says done, shipped, fixed or working.

The reviewer is the `reviewer` role or a check helper that did not build the change. Brief it with
`checker-brief.md`. Visual quality is graded separately (`review-design-pro.md`); the adversarial reviewer notes
visual breakage it trips over but does not grade design.

## 1. Axes for app changes

Check every axis the change touches. Say "not touched" for the others rather than skipping them silently.

1. **Function as a user.** The flow works end to end in the deployed build, with realistic data, including the
   unhappy paths: empty input, duplicates, a bad email, a huge file, the second click, the back button, a reload in
   the middle.
2. **Undo and teardown.** Archive, restore, disconnect, delete, "remove imported data": run them on data you created
   and did not otherwise touch, count before and after, and check nothing else went with it and nothing came back
   that should not (for example, someone who opted out).
3. **Permissions.** Each role (owner, admin, member, guest; free and AI-enabled workspaces) sees and does what the
   product says. Then replay the privileged request with a lower role's session: the server must refuse it too. A
   hidden button is not a permission.
4. **Tenant isolation.** A second workspace's owner cannot see or change the first's records, files, connections,
   jobs or exports, through the UI or by replaying requests and ids.
5. **Secrets.** After a key or token is saved it is never shown again (screens, page source, API responses). Search
   the server logs for every secret you entered and for common token prefixes; report hits redacted. Confirm where
   the secret is stored and that it is not stored as plain text.
6. **Errors in plain words.** No codes, stack traces, internal names or raw ids on user screens; each error says what
   to do next.
7. **Data and money correctness.** Amounts, currencies, dates, time zones, rounding, totals that add up from what the
   page shows. A number in a sentence must be one the reader can add up from the screen.
8. **Cross-module effects.** Events reach the other modules with the right values; external webhooks do not fire
   twice for a restore; switching a module off and on does what the product promises.
9. **Speed.** The budgets in the perf specs hold for the touched pages (median of five, all five reported).

## 2. Axes for product site and content changes

1. **Existing content kept.** The change builds on what exists (pages, structure, wording, indexed URLs). An indexed
   URL is never removed or moved without a redirect and a written map of old to new URLs; removing one needs the
   maintainer's go.
2. **Search basics.** Titles, descriptions, one H1, heading order, slugs, structured data and internal links fit the
   queries the page targets; no internal link points at a redirect.
3. **Accuracy above all.** Every factual claim is checked against its source (archived copy with the quoted text),
   against the product's own facts sheet for claims about One, or phrased as a hypothesis. Nothing invented: no
   sources, quotes, prices, review counts, customers or statistics. Prices are current list prices; time-limited
   offers are removed rather than shown stale. Check the places writers skip: meta descriptions, method notes, table
   cells, image alt text. Check that the page's own description of how it was researched is true.
4. **Consistency across pages.** The same fact about the same vendor reads the same on every page.
5. **Images earn their place.** Swap test: if this image were swapped with the next one, would a reader notice? If
   not, it is decoration, and a defect. Screenshots still show what the paragraph says.
6. **Experience and conversion.** Works on phones (menu reachable from first paint, no sideways scroll), one obvious
   primary action per page, forms ask only what the promise needs, trust signals are real.

## 3. How to report

- One report file per review. At the top: verdict (SHIP, SHIP WITH FIXES, NOT YET), the build it judged (snapshot id,
  verified by the reviewer, not taken from the brief), and counts of blocker / major / minor.
- Each finding: severity, where (route, viewport, file:line if code was read), steps, expected, actual, evidence
  (screenshot path, log line, query result).
- Severity: **blocker** = data loss, security or privacy leak, money wrong, a main flow broken; **major** = a flow
  works only partly, a permission is wrong, misleading text; **minor** = polish.
- List the workspaces and accounts the reviewer created (slugs and emails, no passwords) so they can be cleaned up.
- Report exactly what was seen. Do not soften, and do not invent.

## 4. After the review

- The author fixes blockers and majors in the same cycle, or lists each one for the maintainer with a proposed
  resolution. Minors are fixed or listed.
- Fixes get a recheck of the changed area plus a few untouched neighbours; fixes break neighbours.
- At most five rounds (shared rules section 7). False-alarm storms are fixed by tightening the brief, never by
  dropping the review.

## 5. Evidence in the result handoff

```json
"adversarial_review": {
  "reviewer": "reviewer role, separate session (not the author)",
  "build": "<snapshot id>",
  "axes_checked": ["function", "undo", "permissions", "isolation", "secrets", "errors"],
  "axes_not_touched": ["speed"],
  "findings": {"blocker": 0, "major": 2, "minor": 5},
  "fixed_in_cycle": ["M1", "M2", "m3"],
  "for_maintainer": [{"id": "m4", "question": "...", "proposal": "..."}],
  "report": "$ONE_WORK/reviews/<date>_<slug>.md"
}
```
