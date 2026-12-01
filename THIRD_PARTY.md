# Third-party components

Nothing third-party is bundled as source in this repository except where listed under "Bundled files". Packages are
installed from the lockfiles under their own licences. All licences below permit use, modification and
redistribution together with Apache-2.0 code.

## Bundled files

| File | Origin | Licence |
|---|---|---|
| `apps/web/public/fonts/one-sans-var.woff2` | Latin subset of Figtree (variable, weight axis 300-900; the app uses 400-600). Copyright 2022 The Figtree Project Authors (https://github.com/erikdkennedy/figtree) | SIL Open Font License 1.1 |
| `apps/web/public/fonts/one-display-500.woff2` | Latin subset of Bricolage Grotesque (weight 500). Copyright 2022 The Bricolage Grotesque Project Authors (https://github.com/ateliertriay/bricolage) | SIL Open Font License 1.1 |

The licence text and both copyright notices ship next to the fonts in `apps/web/public/fonts/OFL.txt`. The files
are subsets of the original fonts and keep their original names inside the font files; "One Sans" and "One Display"
are only the CSS family names the app uses for them. Neither font declares a Reserved Font Name. The fonts stay under
the OFL, not Apache-2.0.

## App runtime dependencies (pnpm-lock.yaml, production)

Generated with `npx pnpm licenses list --prod` on the release commit (95 packages). Notes:
- `@img/sharp-libvips-linux-x64` (LGPL-3.0-or-later) is a prebuilt native library that the image library `sharp`
  downloads at install time and loads dynamically. It is not bundled or modified here; LGPL terms are met by
  installing it unmodified from the registry.
- `caniuse-lite` data is CC-BY-4.0 (attribution: the Can I Use project, https://caniuse.com).

| Package | Version | Licence |
|---|---|---|
| tslib | 2.9.1 | 0BSD |
| @img/sharp-linux-x64 | 0.35.5 | Apache-2.0 |
| @playwright/test | 1.64.1 | Apache-2.0 |
| @swc/helpers | 0.5.15 | Apache-2.0 |
| detect-libc | 2.1.2 | Apache-2.0 |
| didyoumean | 1.2.2 | Apache-2.0 |
| playwright | 1.64.1 | Apache-2.0 |
| playwright-core | 1.64.1 | Apache-2.0 |
| sharp | 0.35.5 | Apache-2.0 |
| ts-interface-checker | 0.1.13 | Apache-2.0 |
| source-map-js | 1.2.4 | BSD-3-Clause |
| caniuse-lite | 1.0.30001826 | CC-BY-4.0 |
| anymatch | 3.1.3 | ISC |
| fastq | 1.20.3 | ISC |
| glob-parent | 5.1.2, 6.0.2 | ISC |
| lucide-react | 0.460.0 | ISC |
| picocolors | 1.1.1 | ISC |
| semver | 7.8.6 | ISC |
| @img/sharp-libvips-linux-x64 | 1.3.4 | LGPL-3.0-or-later |
| @alloc/quick-lru | 5.3.0 | MIT |
| @img/colour | 1.1.0 | MIT |
| @jridgewell/gen-mapping | 0.3.13 | MIT |
| @jridgewell/resolve-uri | 3.1.3 | MIT |
| @jridgewell/sourcemap-codec | 1.6.0 | MIT |
| @jridgewell/trace-mapping | 0.3.31 | MIT |
| @next/env | 15.5.29 | MIT |
| @next/swc-linux-x64-gnu | 15.5.29 | MIT |
| @nodelib/fs.scandir | 2.1.5 | MIT |
| @nodelib/fs.stat | 2.0.5 | MIT |
| @nodelib/fs.walk | 1.2.8 | MIT |
| @tailwindcss/container-queries | 0.1.1 | MIT |
| @types/node | 22.20.5 | MIT |
| any-promise | 1.3.0 | MIT |
| arg | 5.0.2 | MIT |
| binary-extensions | 2.3.0 | MIT |
| braces | 3.0.3 | MIT |
| camelcase-css | 2.0.1 | MIT |
| chokidar | 3.6.0 | MIT |
| client-only | 0.0.1 | MIT |
| clsx | 2.1.1 | MIT |
| commander | 4.1.1 | MIT |
| dlv | 1.1.3 | MIT |
| es-errors | 1.3.0 | MIT |
| fast-glob | 3.3.3 | MIT |
| fdir | 6.5.0 | MIT |
| fill-range | 7.1.1 | MIT |
| function-bind | 1.1.2 | MIT |
| hasown | 2.0.4 | MIT |
| is-binary-path | 2.1.0 | MIT |
| is-core-module | 2.18.0 | MIT |
| is-extglob | 2.1.1 | MIT |
| is-glob | 4.0.3 | MIT |
| is-number | 7.0.0 | MIT |
| jiti | 1.21.7 | MIT |
| lilconfig | 3.1.5 | MIT |
| lines-and-columns | 1.2.4 | MIT |
| merge2 | 1.4.1 | MIT |
| micromatch | 4.0.8 | MIT |
| mz | 2.7.0 | MIT |
| nanoid | 3.3.20 | MIT |
| next | 15.5.29 | MIT |
| normalize-path | 3.0.0 | MIT |
| object-assign | 4.1.1 | MIT |
| object-hash | 3.0.0 | MIT |
| path-parse | 1.0.7 | MIT |
| picomatch | 2.3.2, 4.0.7 | MIT |
| pirates | 4.0.7 | MIT |
| postcss | 8.4.31, 8.5.33 | MIT |
| postcss-import | 15.1.0 | MIT |
| postcss-js | 4.1.0 | MIT |
| postcss-load-config | 6.0.1 | MIT |
| postcss-nested | 6.2.0 | MIT |
| postcss-selector-parser | 6.1.6 | MIT |
| postcss-value-parser | 4.2.0 | MIT |
| queue-microtask | 1.2.3 | MIT |
| react | 19.1.10 | MIT |
| react-dom | 19.1.10 | MIT |
| read-cache | 1.0.2 | MIT |
| readdirp | 3.6.0 | MIT |
| resolve | 1.22.14 | MIT |
| reusify | 1.1.0 | MIT |
| run-parallel | 1.2.0 | MIT |
| scheduler | 0.26.0 | MIT |
| server-only | 0.0.1 | MIT |
| styled-jsx | 5.1.6 | MIT |
| sucrase | 3.35.1 | MIT |
| supports-preserve-symlinks-flag | 1.0.0 | MIT |
| tailwindcss | 3.4.19 | MIT |
| thenify | 3.3.1 | MIT |
| thenify-all | 1.6.0 | MIT |
| tinyglobby | 0.2.17 | MIT |
| to-regex-range | 5.0.1 | MIT |
| undici-types | 6.21.0 | MIT |
| util-deprecate | 1.0.2 | MIT |
| postgres | 3.4.9 | Unlicense |

## Development dependencies

Development-only packages (TypeScript, Playwright, type definitions) are listed in the lockfile and installed with
`pnpm install`; they are MIT or Apache-2.0.

## Agent harness

The harness's own third-party list (agent CLIs, key proxy dependencies, open-weight model notes) is in
[harness/THIRD_PARTY.md](harness/THIRD_PARTY.md). No agent CLI is bundled; each is installed and pinned by the
operator.
