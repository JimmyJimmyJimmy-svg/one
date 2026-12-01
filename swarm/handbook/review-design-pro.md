# Design-pro review (anything a person sees)

One is used all day by small-business owners and staff on a laptop, and checked on a phone. It must work and also
look calm, clear and well made. A review that reads only the code, or glances at one screenshot, passes broken and
generic screens alike. So every change to a screen, the shell or the product site gets a review by a separate
session that judges **what renders**, as a senior product designer would before shipping to a paying client
[SA-2b, F-CT-12].

**The general standard is the design handbook that ships in the repo's `harness/` folder:**
`$ONE_REPO/harness/payload/seedling/team/handbook/design.md`. Read it first (as a reference; you do not need to run
the harness, and its `outputs/<project>/` paths mean your review folder here). Its first-screen rules, banned generic
defaults, type and spacing floors, phone rules (menu control on first paint, 44 px targets, no sideways scroll), app
states and the render-measure-look-fix loop all apply to One. This page adds only what is specific to One.

## 1. One-specific rules

**The design system wins.** One already has a visual language: the tokens in `packages/ui/src/styles.css` (light and
dark, mapped to Tailwind names like `bg`, `surface`, `accent`) and the shared components in `packages/ui`. A change
uses them. No raw hex values, one-off font sizes or a module styling its own buttons; if a component is missing, ask
`core` for it. New tokens are fine; renaming or dropping existing ones touches every module and is a contract-level
change. The "write a DESIGN.md and render options" step of that design handbook applies to a new visual direction
for One as a whole (a redesign), not to each screen.

**Behaviour does not change in a visual change.** Routes keep their address and purpose; labels keep their meaning
(reword for clarity only); every `data-testid`, ARIA role and accessible name keeps working; keyboard paths, focus
order, Escape and outside-click behaviour of dialogs and popovers, confirmation before destructive actions, and who
can see what all stay. Any change there is a defect however good it looks.

**Shell rules that people asked for** (and that tests encode):
- one navigation column on desktop; items keep the same order, position and height whether the sidebar is expanded
  or collapsed (collapsed = icons only), and the hide/show control stays at the top in both states;
- notifications open as a popover anchored to the bell (full-screen sheet on phones);
- chat opens as a side panel beside the page on desktop (full-screen sheet on phones);
- Home leads with what needs this person's attention, one action each;
- the AI team entry is highlighted in the accent colour but never looks like the current page.

**Floors** are the design handbook's (contrast, targets, no sideways scroll, reduced motion), plus two that One
adds: control edges at least 3:1 against their background, and a visible 2 px focus ring. Contrast floors are a unit
test in `packages/ui`; keep it green.

**Speed is part of the design.** Pages paint in a fraction of a second today; no heavy images, video backgrounds or
large font files. A font is small and subset.

**No internal vocabulary on screen.** Plain CRM, accounting, marketing and chat words only.

## 2. What the reviewer looks at

- Screens at **1440x900, 768x1024 and 390x844** at the top, middle and bottom of each page that scrolls, plus the
  design handbook's mechanical widths (320 and 1024) for overflow; light theme everywhere, dark theme at 1440 for the main
  screens (dark is a second layout, not a free extra).
- Every state: **populated with realistic demo data** (long names, big numbers, 50 rows), empty, loading, error. Most
  layout bugs only show when populated.
- The member's and the guest's view where they differ.
- The shell scrolls inside its main area, not the document: full-page captures must grow the viewport to the content,
  and overflow is measured on the main area as well as the document. The capture tool in
  `$ONE_TEAM/tools/capture/` (owned by `site`) does both; use it rather than writing your own.
- Capture with the mouse parked and animations disabled, so hover states and mid-fade menus are not mistaken for
  defects.
- Compare with two or three top products in the same field (for a CRM screen, a leading CRM) and with a neighbouring
  One screen (Contacts, Invoices) for consistency of type, spacing, buttons, cards and dialogs.

Use a model that can read images and is at least as capable as the one that built the screen. A cheaper model used
to save cost has passed screens with an oversized headline and the main button below the fold.

## 3. Rounds

1. Mechanical pass first: run the capture tool (and, if you can run it,
   `node $ONE_REPO/harness/payload/visual-check/visual-check.mjs`, which needs Playwright). Every failure in
   its report is fixed before a person-level review.
2. Design review by a fresh reviewer each round, from the screenshots, against this page and the design handbook.
   Verdict SHIP, SHIP WITH FIXES or NOT YET; findings numbered with severity (blocker / major / minor), screen,
   viewport, screenshot path, what is wrong, and a concrete fix (component, token or class level).
3. Fix, recapture the changed screens plus a few untouched ones, review again.
4. At most five rounds. Reviewers tend to flip on minors between rounds; after the cap, fix every blocker and major
   and put the minors on the maintainer's list of known UX minors (with the screen and the reviewer's words).

## 4. Evidence in the result handoff

```json
"design_pro_review": {
  "reviewer_model": "<model with vision>",
  "rounds": 3,
  "build": "<snapshot id>",
  "viewports": ["1440x900", "768x1024", "390x844", "320 and 1024 (mechanical)"],
  "themes": ["light", "dark@1440"],
  "states": ["populated", "empty", "loading", "error"],
  "first_screen_rules_pass": {"1440": true, "768": true, "390": true},
  "reference_products": ["...", "..."],
  "screenshots": "path/to/screens/",
  "findings_per_round": [{"blocker": 0, "major": 3, "minor": 9}, {"blocker": 0, "major": 0, "minor": 4}],
  "minors_to_maintainer": ["..."],
  "verdict": "SHIP WITH FIXES"
}
```
