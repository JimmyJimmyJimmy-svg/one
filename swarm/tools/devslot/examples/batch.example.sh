#!/usr/bin/env bash
# Example batch to run INSIDE a dev slot: one module's end-to-end specs, one spec file per Playwright run (a long
# single run keeps one browser and lets the dev server's memory grow past the watchdog limit), then optional
# design screenshots. Usage from the repo root:
#   swarm/tools/devslot/devslot.sh erp -- swarm/tools/devslot/examples/batch.example.sh erp
# Env: SPECS (space-separated spec names, default: every packages/<module>/e2e/*.spec.ts),
#      OUT (Playwright output folder, default test-results/<module>), DESIGN=1 (also run the design capture spec,
#      screenshots to SHOTS). Secrets such as a demo password come from your environment, never from this file.
set -u
m="${1:?module}"; cd "${ONE_REPO:-$PWD}"
export ONE_E2E_URL="${DEVSLOT_URL:?run me through devslot.sh}"
OUT="${OUT:-test-results/$m}"; rc=0
specs="${SPECS:-$(ls packages/$m/e2e/*.spec.ts 2>/dev/null | xargs -rn1 basename | sed 's/\.spec\.ts$//')}"
for s in $specs; do
  [ "$s" = design-capture ] && continue
  echo "=== $s $(date -u +%T)"; npx playwright test "packages/$m/e2e/$s.spec.ts" --workers=1 --output="$OUT/$s" || rc=1
done
if [ -n "${DESIGN:-}" ] && [ -f "packages/$m/e2e/design-capture.spec.ts" ]; then
  echo "=== design $(date -u +%T)"
  ONE_DESIGN_CAPTURE=1 ONE_SHOTS_DIR="${SHOTS:-$OUT/shots}" npx playwright test "packages/$m/e2e/design-capture.spec.ts" --workers=1 --output="$OUT/design" || rc=1
fi
exit $rc
