# Design handbook: apps and websites that look made for this client

Read this before building or reviewing anything a person will look at: websites, landing pages, web apps,
dashboards, internal tools with a UI. Every rule here was learned from a design that shipped looking generic or
broken. The two failures it prevents:

1. **The generic look.** Default font, default palette, centered hero, three feature cards, a gradient. Technically
   fine, and the client cannot tell it apart from a thousand other AI-built pages.
2. **The broken look.** Overflow on phones, unreadable text, the same photo in five places, a menu that never
   opens. A review that only reads the code, or only glances at one screenshot, passes these.

Taste and correctness are checked separately. `visual-check` finds the broken look. Only looking at the
screenshots against a written direction finds the generic look. Neither replaces the other.

## 1. Direction before pixels

Before writing any styling, write `outputs/<project>/DESIGN.md` (one page; it is part of the deliverable):

- **Audience and feeling.** Who uses it, on what device, in what situation; three adjectives for how it should
  feel (e.g. "precise, calm, workshop-made"). Not "modern, clean, professional": those describe everything.
- **Cues from the client's real world.** Their logo (its *shape* as well as its colours: a round badge suggests
  rounded plates and pill buttons; a stencil mark suggests hard edges), existing site, materials, trade, region,
  photos they uploaded. Read these first; never invent facts about a business.
- **References.** 3-5 real products or sites the result should sit beside in quality (ideally in the client's
  field, and top-tier), and 1-3 anti-references: what it must NOT look like. Say concretely what to take from each
  reference (type scale, density, photo treatment), not "the vibe".
- **Palette with a reason for each colour.** Every colour traces to a source (logo, existing brand, materials,
  the product's job). Write the contrast ratio for each text/background pair you will use (computed, not
  remembered). A bright accent is a fill, never text on a light background.
- **Type pairing.** Choose a display face and a body face on purpose, loaded as web fonts (self-hosted or a font
  service). A default system or framework face for both headings and body needs a written reason.
- **At least three signature details** tied to the cues: button shape, divider style, card or photo framing, a
  number style, an icon treatment, a section rhythm. Changing colours alone never makes a distinct design.
- **The nearest generic look** this could fall into, and the specific choices that keep it out of it.

**Then render before you build.** For a new identity, build the first screen (site hero, or the app's main
screen) in two or three genuinely different directions as static previews. Screenshot them at 390 and 1440, pick
from the rendered images (not from descriptions), note why in DESIGN.md, and build the rest from the winner.
When the operator's request is about the look, or the choice is close, show them the options instead of
picking.

**When a design already exists** (the operator's brand guide, an existing site or app, a design package they
supplied): it wins. Use its tokens, fonts and components exactly. Restyle by changing what is asked, never by
rebuilding: a redesign that throws away the existing visual language is rejected. The client's brand wins on
client surfaces; never impose your own taste over it.

## 2. Banned defaults (the generic look)

Do not ship any of these unless DESIGN.md says why this client needs it:

- An unmodified framework or component-library theme (stock shadcn/Tailwind slate + indigo/violet, stock
  Bootstrap, stock Material). Using the library is fine; shipping its default look is not.
- Purple/blue gradients, gradient text, glassmorphism and blurred glass panels, glowing blobs, "sparkle" or
  lightning icons, emoji used as icons, floating 3D shapes.
- The template skeleton: centered hero, three identical feature cards with icons, logo strip, testimonial
  carousel, pricing table, footer, in that order, for every client.
- Cards inside cards; a border AND a shadow on the same element; heavy drop shadows; a different border radius on
  every component.
- Stock photos of people pointing at laptops; AI images with text in them (image models mangle letters: generate
  a mark only and set the wordmark in live type); invented statistics, logos, reviews or team members.
- Marketing filler: "elevate", "unlock", "seamless", "cutting-edge", "exceptional", "solutions". Write what the
  thing does, in the audience's words.
- Lorem ipsum, "Your headline here", grey boxes, broken-image icons. A missing image becomes a labelled,
  on-brand placeholder that looks different from every other placeholder, or the slot goes text-only.

## 3. The system: tokens, type, space, colour

- **One source of tokens** (CSS variables or the framework theme): colours, font families, type scale, spacing,
  radius, shadows. No raw hex values or one-off font sizes outside it. One visual language across every page or
  screen: no page with its own palette or nav.
- **Type.** A small scale (about 3-5 sizes) with clear jumps; display sizes really large on desktop (a hero
  headline in small text is a defect). Body 16-18px, line-height 1.4-1.6, reading width 45-75 characters (about
  60ch). No light/thin weights for text under 24px. Nothing readable under 12px; on phones nothing under 14px.
- **Space.** Generous and rhythmic: section padding about 80-120px on desktop, 48-64px on phones; related items
  8-12px apart; alternate section backgrounds or use whitespace instead of dividers.
- **Colour carries meaning.** Accent = action. Success, warning and error have fixed colours and are never used
  for decoration. Text contrast at least 4.5:1 (3:1 for large text), including text on sticky bars, on
  images and on buttons.
- **Restraint where it helps reading, character where people touch the product.** Depth from surface colour and
  1px lines rather than shadows; one primary action per band, secondary actions visibly secondary; motion subtle,
  purposeful, and off under `prefers-reduced-motion`. Restraint does NOT mean plain: the signature details from
  DESIGN.md are what make it recognisable.
- **Identity details everywhere it shows:** favicon, app icon/manifest, page titles, social preview image, empty
  states, emails. A default favicon or the framework's default accent colour is a bug.

## 4. Layout and composition

- **The first screen** (checked at 1440x900 and 390x844): one headline of 5-10 words, at most 2 lines on desktop
  and 3 on phones; a supporting line under about 150 characters; the primary action visible without scrolling.
  For apps: the main task is reachable on the first screen, not behind onboarding.
- **Bounded, composed images.** A hero image beside or above text, contained (on desktop at most ~560px tall;
  on phones at most ~60% of the screen, above the text). At most one full-bleed image per page. Images never take
  more than the screen; leave breathing room.
- **Columns follow content weight** (the heavier side gets the wider column); align columns to the top. No row of
  a short image beside a long text block that leaves a big empty gap.
- **Every image earns its slot.** No file appears twice on a page. Swap test: if you swapped it with the next
  image, would a reader notice? The image, the headline and the alt text agree on the subject. Photos of the
  client's own work, place or product beat any stock photo.
- **Content containers fill their section on desktop.** A card capped narrow for phones (`max-width` + auto
  margins) needs an explicit desktop release, or it floats small in a wide section.
- **Long lists are organised:** grouped and ordered by importance, not one flat wall of cards.

## 5. Phones and desktops

Design for the phone and the desktop as two first-class layouts, not one stretched layout. Check at 320, 390,
768, 1024 and 1440 wide.

- No horizontal scroll at any width; nothing sticks out of its container.
- Navigation: on phones a visible menu control on first paint (44x44 minimum, with a close control), and the
  primary action (e.g. Call, Book, Sign in) next to it. Never hide the only navigation inside a desktop-only
  container.
- Touch targets at least 44x44px and at least 8px apart. Form inputs at 16px text or larger (smaller makes
  iPhones zoom the page). Fixed bottom bars get matching bottom padding on the content.
- Sticky headers get a solid background: `backdrop-filter` blur on a sticky bar traps fixed mobile menus.
- Hover menus need a hover bridge (padding, not a margin gap) and also open on tap. Test them with a pointer path,
  since a screenshot cannot catch a menu that closes on the way to it.
- Make sure the desktop breakpoints actually apply at 1280/1440: a layout that silently stays single-column on
  desktop is a common defect. Don't trust a utility class (`md:hidden`) to win against custom CSS that sets
  `display`; check the render.
- Button rows wrap or stack before they clip (watch 1024px, where two-column heroes get narrow).

## 6. Apps specifically

- Design every state: empty (with the next action, never a giant illustration), loading (skeletons shaped like the
  content), error (what happened and what to do), and **populated with realistic data**. Review the populated
  state, not only the empty one: most layout bugs only appear with real-length names, long numbers and 50 rows.
- Seed realistic demo data for review screenshots (plausible names and values, never "Test 1", never invented
  claims presented as real).
- Dense screens (tables, dashboards) still follow the type and spacing scale: align numbers right in a tabular
  figure style, keep row heights consistent, keep the primary action in one predictable place.
- On phones, one main task per screen, primary actions within thumb reach (lower part of the screen), and form
  state saved as people type.
- If a dark mode exists, review it too: it is a second layout, not a free extra.

## 7. Checking: render, measure, look, fix

The builder never certifies their own design. "It looks right" from the author, or a property list, or finding
the right font name in the CSS, is not evidence. The evidence is the render.

1. **Run it** (local dev server or a preview deploy) with realistic content.
2. **`visual-check --out outputs/<project>/qa/visual-check <url> [<url> ...]`** on every distinct page or screen
   type. It renders at 320/390/768/1024/1440, saves top, scrolled and full-page screenshots, and fails on:
   horizontal scroll, controls outside their container, text contrast (also on sticky bars after scrolling),
   fonts that did not load, broken, stretched or repeated images, leftover lorem/TODO/markdown/`undefined`, tap
   targets and input sizes on phones, missing viewport tag, script errors. It warns on default typefaces, tiny or
   thin text, long headlines, no visible action on the first screen. **Every FAIL is fixed before review**; each
   WARN is fixed or has a written reason. For pages behind a login or flows with steps, write a short Playwright
   script that signs in with demo data and screenshots each step at 390 and 1440 into the same folder.
3. **Look at the screenshots** (open the image files; do not judge from code). Then check, in this order:
   - Does it follow DESIGN.md (palette, type, signature details)? Would someone recognise this client without the
     logo? Name the generic look it is closest to; if it is close, it fails.
   - Compared with the references side by side, what do they do better (type scale, spacing, photography,
     restraint)? Fix the biggest gap.
   - The first-screen rules, phone layout, every state, the scrolled state of sticky elements.
   - Copy: real, specific, no filler, no placeholder, no typos; images match what the text says.
4. **Independent review before "done".** A reviewer that did not build it (the visual-qa role, or a helper
   checker with only the screenshots, DESIGN.md and this handbook) gives PASS / PASS WITH FIXES / FAIL with
   numbered fixes (file, element, current -> proposed). Review as a senior agency designer would for a paying
   client. Treat its findings as findings to verify, not as authority: re-look at the cited screenshot.
5. **Fix and re-check.** Re-run `visual-check` and re-review the changed screens plus a few untouched ones (fixes
   break neighbours). At most 5 passes; if two passes find different kinds of major problem, the direction or the
   brief is wrong: go back to DESIGN.md rather than looping.

Your reply to the operator includes the live or preview URL, the verdict, and 2-3 screenshot paths (phone and
desktop), so they see the design, not just a description of it.
