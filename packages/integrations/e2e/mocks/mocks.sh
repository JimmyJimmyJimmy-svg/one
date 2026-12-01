#!/usr/bin/env bash
# Local stand-ins for Stripe and Twilio, used so the contract tests run without any provider account
# (never use live Stripe keys or a production Twilio account for tests).
#   Stripe: stripe-mock (Stripe's official OpenAPI-driven mock), pinned release, sha256 checked at install.
#   Twilio: Prism (Stoplight) serving Twilio's published OpenAPI spec (twilio-oai), pinned tag.
#   SDK:    official stripe + twilio npm packages, used ONLY to cross-check webhook signatures.
# Both mocks validate every request against the provider's spec (unknown/missing params -> 400/422).
#
#   e2e/mocks/mocks.sh install   # once per box
#   e2e/mocks/mocks.sh start     # prints the env line for the contract tests
#   e2e/mocks/mocks.sh test      # start + run providers/{stripe,twilio}/test/*.contract.test.ts + stop
#   e2e/mocks/mocks.sh stop
set -euo pipefail
D="${ONE_MOCKS_DIR:-$HOME/.local/opt/one-mocks}"
SM_VER=0.206.0
SM_SHA=b6fe5a8f02aaeb5a5001710b304fc93a222f1983a9a6050a38f55cfdc48b8d19
OAI_TAG=2.11.1
OAI_SHA=f5efc0ed7078b035f675e04aa2774eaea43a0606c1d699b1fd35759258e5ddc6
SM_PORT=${SM_PORT:-12111}; PRISM_PORT=${PRISM_PORT:-4010}
PKG="$(cd "$(dirname "$0")/../.." && pwd)"; ROOT="$(cd "$PKG/../.." && pwd)"

install() {
  mkdir -p "$D/stripe-mock/v$SM_VER" "$D/twilio-oai" "$D/prism" "$D/sdk"
  ( cd "$D/stripe-mock/v$SM_VER"
    [ -x stripe-mock ] || { curl -fsSL -o sm.tgz "https://github.com/stripe/stripe-mock/releases/download/v$SM_VER/stripe-mock_${SM_VER}_linux_amd64.tar.gz"
      echo "$SM_SHA  sm.tgz" | sha256sum -c - && tar xzf sm.tgz; } )
  ( cd "$D/twilio-oai"
    [ -f twilio_api_v2010.json ] || curl -fsSL -o twilio_api_v2010.json "https://raw.githubusercontent.com/twilio/twilio-oai/$OAI_TAG/spec/json/twilio_api_v2010.json"
    echo "$OAI_SHA  twilio_api_v2010.json" | sha256sum -c - )
  ( cd "$D/prism"; [ -x node_modules/.bin/prism ] || { npm init -y >/dev/null; npm i --no-fund --no-audit @stoplight/prism-cli@5.14.2; } )
  ( cd "$D/sdk"; [ -d node_modules/stripe ] || { npm init -y >/dev/null; npm i --no-fund --no-audit stripe@17.7.0 twilio@5.13.1; } )
}

up() { curl -s -o /dev/null -m 2 "$1"; }
start() {
  up "http://127.0.0.1:$SM_PORT/v1/account" || { nohup "$D/stripe-mock/v$SM_VER/stripe-mock" -http-port "$SM_PORT" -https-port $((SM_PORT+1)) >/tmp/one-stripe-mock.log 2>&1 & echo $! > /tmp/one-stripe-mock.pid; }
  up "http://127.0.0.1:$PRISM_PORT/" || { nohup "$D/prism/node_modules/.bin/prism" mock -h 127.0.0.1 -p "$PRISM_PORT" "$D/twilio-oai/twilio_api_v2010.json" >/tmp/one-prism.log 2>&1 & echo $! > /tmp/one-prism.pid; }
  for _ in $(seq 60); do up "http://127.0.0.1:$SM_PORT/v1/account" && up "http://127.0.0.1:$PRISM_PORT/" && break; sleep 1; done
  echo "ONE_MOCK_STRIPE_URL=http://127.0.0.1:$SM_PORT ONE_MOCK_TWILIO_URL=http://127.0.0.1:$PRISM_PORT ONE_MOCKS_SDK_DIR=$D/sdk"
}
stop() { for p in /tmp/one-stripe-mock.pid /tmp/one-prism.pid; do [ -f $p ] && kill "$(cat $p)" 2>/dev/null; rm -f $p; done; true; }

case "${1:-}" in
  install) install ;;
  start) start ;;
  stop) stop ;;
  test) install >/dev/null; envs=$(start | tail -1); trap stop EXIT
        cd "$ROOT" && env $envs node --test --experimental-strip-types "$PKG"/src/providers/*/test/*.contract.test.ts ;;
  *) echo "usage: $0 install|start|stop|test" >&2; exit 2 ;;
esac
