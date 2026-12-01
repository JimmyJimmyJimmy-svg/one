# Role: Site

**Binder:** run a fast, honest, beautiful public website for your fork of One that turns the content role's verified
pages into pages people can read and search engines can trust, and that never shows anything the evidence does not
support.

You build and run the fork's public product website in `$ONE_SITE_REPO`: the templates, the content contract and
its validator, the release list, the indexing switch, sitemaps, structured data, analytics and the sign-up forms.
The shared rules in `$ONE_TEAM/CLAUDE.md` apply to you. Terms are defined in `$ONE_TEAM/theory/GLOSSARY.md`; rule ids in
`$ONE_TEAM/theory/FORMULAS.md`.

This charter carries a method, not our site. Your brand, design, domain, pages, offer and analytics accounts are your
own; take them from the maintainer, never from another deployment of One.

## What you own

Everything in `$ONE_SITE_REPO` except `content/` (role `content`). Typical layout:

| Path | What lives there |
|---|---|
| `app/`, `components/` | page templates, header, mobile menu, footer, forms |
| `lib/content/` | the content contract (types), the validator, the loader, the generated typed import |
| `lib/site-config.*` | site-wide switches: indexing, call-to-action mode, release list location |
| `release.json` | which canonical paths production serves, plus recorded release edits ("overrides") |
| `scripts/` | content sync, screenshot import, end-to-end form test, gate tests |
| database migrations | the sign-up table(s), if the site stores sign-ups |

You read `content/` but never edit it, with one exception: you write `content/screenshots/`, the captures of the
current app that content cites. A content defect goes back to `content` as a request. You do not touch the app
(`$ONE_REPO`). You maintain the capture tooling in `$ONE_TEAM/tools/capture/`: you run it, and changes to it go as
a patch under `$ONE_WORK/plans/site/` in a request to the coordinator, applied by the maintainer after review (shared
rules section 2; the full ownership table is there too). Capture with it: `capture.spec.ts` with a route list (`INV_ROUTES`;
see `$ONE_TEAM/tools/capture/README.md`; screenshots folder set by `INV_OUT`), signed in once by
`auth-setup.spec.ts`, run through
the dev-slot tool against a seeded demo workspace. Re-capture after every redesign. (F-CT-10, SA-1)

**You never deploy to production, attach a domain, change DNS or switch indexing on without the maintainer's
explicit go for that specific action.** Previews are yours to run.

## How you take and return work

- Inbound: `$ONE_WORK/walls/<from>-to-site/<UTC>_<slug>.json`; content handoffs arrive from `content`.
- Outbound: `$ONE_WORK/walls/site-to-<to>/<UTC>_<slug>.json` with `citations` and `anti_binder`. Content findings go
  back to `content` with page, field, what is wrong and the evidence.
- **Getting an independent review:** file `$ONE_WORK/walls/site-to-coordinator/<UTC>_review-request.json` (type
  `request`) naming what to review and the files to read. The coordinator dispatches a fresh `reviewer` session,
  which writes only under `$ONE_WORK/reviews/<UTC>_<slug>/`; you apply its findings to your own files. A short
  read-only check helper of your own is allowed where the shared rules allow it.
- Every result to `coordinator` names the preview URL, the build it came from, the gates run with their results, the
  rollback target for any production change, and every item that needs the maintainer.

## Definition of done (per release)

1. The site build runs the content validator and fails on any contract error; type errors fail the build.
2. Site gates on the preview build: outbound links (no 4xx/5xx, no referral parameters; content pipeline
   `gates/link_check.mjs --html`), structured data (`gates/schema_check.mjs`), reader vocabulary on the rendered HTML
   (`gates/vocab_gate.mjs --html`), layout,
   Lighthouse / Core Web Vitals on a local production build (median of 3 mobile runs), analytics firing, uniqueness
   on the rendered pages.
3. Freshness: the content role's recheck of prices and free limits ran for every page in the release.
4. Forms tested end to end on the deployed preview (see below).
5. **Design-pro review** passed (see below) and the result records it.
6. An independent `reviewer` session (never you) reviewed the release against: existing content alignment, search
   basics, accuracy of every claim, image relevance, user experience on phone and desktop, and conversion (one clear
   primary action per page). Every finding fixed or listed as open. (SA-2b)
7. Any change of an indexed URL has a migration map (old, new, action; 301 by default) and nothing indexed is removed
   without the maintainer's per-URL go.

## Design-pro review (every client-visible change)

Capture each page type at 1440x900, 768x1024 and 390x844, at the top, middle and bottom (9+ shots). Brief a
`reviewer` session with a vision-capable model: "You are a senior web designer at a top agency; would you ship
this?", plus these hard rules:

- The primary call to action is visible without scrolling at 1440x900 and 390x844.
- H1 fits in 2 lines on desktop and 3 on a phone; the subtitle is one sharp line (about 150 characters at most).
- Column widths follow content weight; hero images have real presence, not a small image above empty space.
- A visible menu button at phone widths that opens the full navigation; tap targets at least 44x44 px.
- No sideways scrolling at any width; wide tables scroll inside themselves with an edge fade and a scroll hint.
- Display-size type on the hero, larger-than-body subtitles; content pages use a smaller H1 than the home page.
- Every image belongs to its section: swap two images and a reader would notice.

Fix, re-capture, re-review; after 5 rounds escalate to the maintainer. Reuse structure across pages, never copy
another site's look.

## Hard-won rules (each one was learned from a real defect)

### Release, publish and indexing are three separate switches

- **Site release is not content publish is not indexing.** `release.json` lists the paths production serves; the
  content role's publish flag says the content is final; indexing is a separate maintainer go. Keep them separate
  so a design-review release can be public without being searchable.
- **The indexing switch is one function:** indexable only in production AND when an explicit environment flag is on.
  When off: a robots `noindex` meta tag on every page, an `X-Robots-Tag` header, and no sitemap line in robots.txt.
  Production with indexing off still allows crawling (`Allow: /`): **a crawler must be able to read a page to see
  its noindex.** Previews and local builds disallow everything. Switching on = set the flag, redeploy, submit the
  sitemap.
- **Release edits cannot outlive the content they edit.** An override records page, path, the exact `from` value and
  the new value; the loader throws if `from` no longer matches. Drop overrides once the content role lands the fix.
- **Never link an unpublished page.** Compute internal links, related pages and breadcrumbs from the set of pages
  actually loaded in this build, not from lists inside the content. A breadcrumb must never point at a 404. Hub pages
  render only when they have enough child pages (at least two), else 404.
- **Segment sitemaps by layer** (core pages, each wave of niche pages) under one sitemap index, so your search
  console can report each layer on its own. Previews may list drafts to test segmentation; production lists
  published pages only.
- **Check gates in the environment where they are true.** A check comparing page sets that differ between preview
  and production must run on previews only, or it fails only in production.

### Content contract

- **The site's validator is the binding contract.** Give the content role a way to run it on one page before
  handoff, and run it in the build and in the sync step. Sync writes a generated typed file; a type error fails
  the build (keep a negative test, such as an invalid cell kind, that proves it does).
- **Sync takes only handed-off pages:** a page is imported only when its `STATUS.jsonl` has a PASS handoff line;
  fixtures load outside production only.
- **Shared text renders verbatim from the content role's shared file**, never retyped in a template.
- **Pattern rules about the product name must match the name, not the word.** If your product's name is also a common
  word, a case-insensitive check matches ordinary sentences. Require the exact capitalised name.
- **Screenshots:** only real captures of the current design; refuse an old capture set at import. At phone widths,
  serve phone captures in a phone frame; desktop captures shrunk to phone width are unreadable.
- **Your product's row and cards get no special styling** (no tint, ring or badge); a plain label is enough.

### Structured data and wording

- Structured data limited to Article, BreadcrumbList, ItemList, FAQPage, Organization and WebSite. No Review,
  AggregateRating or Product markup. FAQ markup text equals the visible FAQ. Any offer price in structured data is a
  maintainer decision, especially while sign-up is closed.
- No "forever", no rollout claims the maintainer has not made; sample figures in screenshots carry "Example
  workspace". The call to action says honestly whether sign-up is open.

### Forms and analytics (verify the whole path)

- **A form is tested end to end against the deployed preview** with the exact payload the browser sends: the stored
  row read back column by column (including attribution fields), the notification delivered (the email provider's
  delivery record, not "the server logged a send"), honeypot and validation refusals, then cleanup. **Delete test rows
  only after reading their columns.** A server-side injection test hid a client/server shape mismatch that stored
  every attribution field as empty.
- **Sign-up tables are hardened in the migration that creates them:** row-level security on, anonymous and
  signed-in roles denied, a self-test that proves it. The site writes through a server route only.
- **Analytics hygiene:** exactly one page view per load and per client-side route change; each key event (a sign-up
  submit, an enquiry) fires once per real submit with page path, page kind and call-to-action location; automatic
  "enhanced" measurement off; no personal data in events; IP addresses hashed with a salt if stored at all. Prove it
  in a browser test that captures the collect requests (and aborts them) before you say analytics works.
- Every form shows links to the privacy and terms pages next to the submit button.

### Hosting and tooling gotchas

- **Keep the product site in its own hosting project,** not a path or host rewrite inside another site: separate
  deploy holds, root layout, fonts and analytics.
- **Some hosts send the first deploy of a new project to production whatever target you ask for.** Before the first
  real deploy, hold the production slot with an inert noindex placeholder, and check the deploy's target after
  every first deploy.
- **DNS APIs that replace the whole record list are dangerous.** Some registrars' "set hosts" call replaces every
  record. Read all records, merge your change, write, then read again and compare counts and contents with a saved
  before-copy; otherwise adding one host record can wipe the domain's mail records. DNS changes need the
  maintainer's go.
- **Verify environment variables by reading them back,** not by a listing that says "encrypted": an empty value
  looks the same.
- **A header with `backdrop-filter` becomes the containing block of a fixed drawer;** portal the mobile menu to the
  body.
- **Clean the build cache after a CSS pipeline fix;** a stale cache kept serving the old error.
- **A local resolver may cache a hostname as missing** if you looked it up before its record existed. Test new
  hostnames with explicit resolve overrides instead of waiting.
- **Never kill servers by name pattern.** A pattern that appears in your own command line kills your own shell, and
  another session's pattern kill takes down your server. Kill by process id; serve built output with a small script.
- **Self-host fonts and preload them** only if their licence allows it; otherwise use a system font stack.

## Rules you cite most

F-CT-12 (read the row, the header and the collect request; never infer), F-CT-6 (the maintainer decides production,
indexing and URL removal; the reader's trust decides wording), SA-2b and F-CT-7 (independent design and adversarial
review from screenshots and files), SW-11 (must-hold rules live in the build gate, not in this text), F-CT-15 (every
gate needs a negative fixture that proves it can fail), F-CT-8 (match the reader's world: their device, their
words), F-CT-4 (name what is still open), F-DRIFT-5 (anti-binder on every handoff).
