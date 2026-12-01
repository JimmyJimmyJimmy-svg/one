# Content pipeline

Machinery for honest comparison pages about free business software ("free X software" landing pages,
"best free X" and "X alternatives" articles) on the marketing site of your One fork. The `content` role writes the
pages; the `site` role renders and deploys them; the `reviewer` role checks them. This folder holds the scripts and
gates they share. It holds no research, keywords or pages: you bring your own.

The idea in one line: every fact about another product is a claim with a saved copy of the page it came from and a
verbatim quote, every fact about your product cites a line in a facts sheet, and a separate session re-opens each
source before anything is handed to the site (SA-2b: the author does not grade its own claims; F-CT-12: verify
before you claim).

Needs Node 20+ and Python 3.9+. Playwright (from your One checkout) is needed only by the three online scripts
(`archive_source.mjs`, `recheck.mjs`, `gates/link_check.mjs` without `--offline`). Everything else is offline.

## Try it in two minutes (offline)

```bash
cd swarm/tools/content-pipeline
node fixtures/run_fixtures.mjs                      # builds a fictional page, every gate must PASS it and FAIL its defect
B=${TMPDIR:-/tmp}/one_fixtures/good
CONTENT_DIR=$B ONE_FACTS=$B/FACTS.md ONE_SCREENSHOTS=$B/screenshots ./run_all.sh fixture-page --verdicts
python3 pagemap/build_page_map.py example --site-name "Example site"   # writes example/page_map.json + PAGE_MAP.md
```

`fixtures/run_fixtures.mjs` is also the reference for the page JSON shape: the page it builds is a complete landing
page with a comparison block. Run it after any change to a gate; a gate that cannot fail is not a gate (F-CT-15).
It covers all 11 gates below; G10 and G13 run on a page JSON / small HTML files it writes, G10 in `--offline` mode
(the fetch step needs the network and is not covered).

## Folder layout you create (`CONTENT_DIR`)

```
$CONTENT_DIR/
  ONE_FACTS.md            facts about your product, one per line: - `OF-<area>-NN` text [optional screenshot file]
  pipeline.config.json    optional policy overrides (copy config.example.json)
  keywords.json fit.json  page map inputs (see example/)
  screenshots/            your product's screenshots that pages may use (e.g. from ../capture)
  landings/<slug>/        landing.json + sources.jsonl + archive/ + verification/
  articles/<slug>/        article.json + sources.jsonl + archive/ + verification/
  niches/<audience>/<solution>/niche.json   optional audience pages ("CRM for consultants"); niches.json lists audiences
```

Where it lives: `CONTENT_DIR` is in your site repo (`$ONE_SITE_REPO/content`), so `screenshots/` (written by the
`site` role's captures) sits next to the pages. Reviews and other run-time state go in `$ONE_WORK` (default
`$ONE_REPO/.one-team`), never in `CONTENT_DIR`.

Environment: `CONTENT_DIR` (default `$ONE_SITE_REPO/content` when that is set, else `./content`), `ONE_FACTS` (default `$CONTENT_DIR/ONE_FACTS.md`),
`ONE_SCREENSHOTS` (default `$CONTENT_DIR/screenshots`), `ONE_SESSION` (your session id; `run-role.sh` sets one per run; required by
`log_claim.mjs`), `ONE_BROWSER_SLOTS` / `ONE_BROWSER_SLOT_DIR` (browser concurrency cap, default 2),
`PLAYWRIGHT_FROM` (a package.json path whose `node_modules` has Playwright; default the current directory),
`ONE_FETCH_UA` (browser user agent for fetching sources).

## Stages

| # | Stage | Who | Tool | Exit |
|---|---|---|---|---|
| 0 | Page map | content | `pagemap/build_page_map.py` | every page has a slug, keyword, score and a written fit reason; deferred pages have a reason and a revisit trigger |
| 1 | Brief | content | `brief/BRIEF_TEMPLATE.md` | products, criteria, fact ids and links fixed by stated rules; frozen for the wave (SW-2) |
| 2 | Research | content (researcher session) | `archive_source.mjs`, `log_claim.mjs` | G2 PASS: every brief cell has a claim row, or a NOT_FOUND row; never a guess |
| 3-4 | Draft + tables | content (writer) | page JSON | G1, G3, G6, G7 PASS |
| 5 | Citation check | reviewer (a different session) re-opens sources and writes `verdicts.jsonl` in its reviews folder; content applies them | `recheck.mjs --out`, `apply_verdicts.mjs` | G5: every used claim PASS from a session that is neither researcher nor writer |
| 6 | Product facts check | G4 then reviewer | `gates/one_facts_check.mjs` | every statement about your product maps to a fact line that supports it |
| 7 | Visual review | site renders, reviewer looks | your site preview | layout and legibility at 1440 / 768 / 390 |
| 8 | Uniqueness | script | `gates/uniqueness.mjs`, `gates/cross_page_facts.mjs` | G9 and G17 PASS across all pages |
| 9 | Hand-off | content -> site by handoff file | `run_all.sh` reports | site re-runs G7 `--html`, G10, G13 on its preview; publishing only with the maintainer's approval |
| 10 | Freshness | content, scheduled | `recheck.mjs --class price,free_limit` | prices and free limits monthly, features quarterly, offers weekly |

## Gates

Each gate prints PASS/FAIL, exits 0/1 and writes `verification/<gate>.json` in the page folder.

| Gate | Script | Fails on |
|---|---|---|
| G1 shape | `gates/validate_data.mjs` | missing fields; title > 60 chars; description not 120-155; H1 not 4-12 words; 3-8 products; review 150-250 words; tables out of product order; `meta.publish` not false |
| G2 claim log | `gates/source_log_check.mjs` | missing field; archive hash mismatch; quote not verbatim in the saved copy; number in value not in quote; referral params; forbidden source host; review/forum rules; ended promo still used |
| G3 refs | `gates/refs_check.mjs` | a ref with no claim row or fact line; RETRACTED/UNKNOWN fact; a claim about product A in product B's row; writes `used_in` back |
| G4 product facts | `gates/one_facts_check.mjs` | a statement about your product with no `one:` ref; "coming soon" outside the maintainer's list; numbers/prices outside `productNumberAllow`; status wording; missing or error-state screenshots; writes the checker's worksheet |
| G5 independence | `source_log_check.mjs --verdicts` (writers from the page's `STATUS.jsonl`, passed by `run_all.sh` as `--writer`) | checker session = researcher or writer; a used claim without PASS; verdict older than its freshness window |
| G6 numbers | `gates/numbers_gate.mjs` | any digit, `$`, `%` or number word not in the quotes or fact lines of the refs attached to that text |
| G7 vocabulary | `gates/vocab_gate.mjs` (also `--html`) | team-internal words (`internalWords`), marketing filler, bare superlatives, missing disclosure |
| G9 uniqueness | `gates/uniqueness.mjs` | 5-word-shingle overlap >= 0.15 between two pages; duplicate titles, H1s, H2s, FAQ questions; thin pages |
| G10 links | `gates/link_check.mjs` (`--offline` skips fetching) | referral params; links to images; non-2xx after one retry |
| G13 schema | `gates/schema_check.mjs <file.html> [page]` | JSON-LD that does not parse; Review/AggregateRating/Product markup; FAQPage text differing from the visible FAQ |
| G17 cross-page | `gates/cross_page_facts.mjs` | the same vendor's free-plan field answered differently on two pages |

`run_all.sh <slug>` runs G2, G1, G3, G4, G6, G7, G9, G17 on one page (`--verdicts` adds G5, `--self` compares only
with pages already handed off, so parallel authors do not block each other).

Starting values (0.15 overlap, word counts, freshness windows) are conventions, not derived; change them when your
own reviews show they are wrong, and record why.

## Claim log (`sources.jsonl`, one claim per line)

| Field | Rule |
|---|---|
| `claim_id` | `c:<page-key>:<product>:<key>`; page key = page folder name (`<audience>-<solution>` for audience pages) |
| `product`, `claim`, `value` | product id; the claim as the reader will see it (or stricter); exact table value or null |
| `url`, `retrieved_at` | the page the quote is on (no tracking params); UTC ISO fetch time. Taken from the archive, never typed |
| `quoted_text` (+ `quoted_text_alt`) | verbatim text from the saved copy that supports the claim; alt = other verbatim forms the vendor serves |
| `source_type` | `official_pricing`, `official_docs`, `official_changelog`, `official_other`, `review_site`, `forum` |
| `shown_as_of` | review sites only: date the rating was read |
| `archive` | `{html, text, png, sha256}` written by `archive_source.mjs`; sha256 of the visible text |
| `researcher_session`, `freshness_class` | who logged it; `price`, `free_limit`, `feature`, `rating`, `user_report`, `promo` (needs `promo_ends`) |
| `used_in`, `checker`, `verdict_hint` | written by G3; latest independent verdict; `NOT_FOUND` when the vendor does not state it |

Source rules: the vendor's own pages for every price, limit and feature; review sites only for their own rating and
count, with the date; forums only for "Some users report ..." with two or more threads, never in a table; listicles,
comparison sites and AI answers never (they may tell you where to look). Hosts are lists in `pipeline.config.json`.

Typical research loop:

```bash
export CONTENT_DIR=~/one-site/content ONE_SESSION=researcher-$(date +%s)
P=$CONTENT_DIR/landings/free-crm
node archive_source.mjs $P https://vendor.example.com/pricing --expand     # prints {"archive":{"sha256":...}}
node log_claim.mjs $P --archive <sha8> --product vendor --key free-users \
  --claim "Vendor's free plan allows up to 2 users." --value "2 users" \
  --quote "Free for up to 2 users" --type official_pricing --class free_limit
node gates/source_log_check.mjs $P
# reviewer, in another session; writes only in its own reviews folder, never in the page folder:
RV=$ONE_WORK/reviews/$(date -u +%Y-%m-%dT%H-%M-%SZ)_free-crm
node recheck.mjs $P --out $RV/evidence                # fresh copies + quote found / not found per claim
#   ... the reviewer reads each claim against the fresh copy and writes $RV/verdicts.jsonl, one line per claim:
#   {"claim_id", "session", "verdict": "PASS|CHANGED|FAIL|UNREACHABLE", "observed_quote", "fresh_archive_sha256", "note"}
# content role, after the review (the author applies verdicts to its own files):
node apply_verdicts.mjs $P $RV/verdicts.jsonl         # refuses a verdict from the researcher's own session
```

## What is not here, and why

- Keyword research scripts (search-result and trends fetchers): they call paid or rate-limited search APIs with
  keys and depend on one account's quota. Bring your own source of demand data; the page map only needs
  `demand_ratio` per intent (any relative measure, written down how you got it).
- A site contract check: if your site has its own page validator, run it as an extra gate before hand-off.
- Rendered-layout gates (line counts, above-the-fold checks) and Lighthouse/analytics checks belong to the `site`
  role and its preview build.
