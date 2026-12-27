#!/usr/bin/env bash
# RFC-690 P0-6: Shared E2E discovery, LPT shard planning, and sharded execution script
# invoked by `.github/workflows/e2e-macos.yml` (1 shard, RFC-742); Linux/Windows run `&e2e-steps` of ci-work.yml.
set -euo pipefail

: "${AW_E2E_TIER:?AW_E2E_TIER is required}"
: "${AW_E2E_SHARD:?AW_E2E_SHARD is required}"
: "${AW_E2E_SHARDS:?AW_E2E_SHARDS is required}"
: "${AW_E2E_TIER_EXCLUDE:?AW_E2E_TIER_EXCLUDE is required}"
: "${PLAYWRIGHT_JSON_OUTPUT_NAME:?PLAYWRIGHT_JSON_OUTPUT_NAME is required}"
: "${AW_E2E_SHARD_PLAN:?AW_E2E_SHARD_PLAN is required}"
: "${AW_E2E_SHARD_TIERS_JSON:?AW_E2E_SHARD_TIERS_JSON is required}"

DISCOVERY_SPECS=()
if [ "$AW_E2E_TIER" = "os-core" ]; then
  while IFS= read -r spec; do
    spec="${spec%$'\r'}"
    if [ -n "$spec" ]; then
      DISCOVERY_SPECS+=("$spec")
    fi
  done < <(bun -e "import { OS_CORE_E2E_SPECS } from './scripts/ci/e2e-shards.ts'; console.log(OS_CORE_E2E_SPECS.join('\n'))")
fi

if [ "${RUNNER_OS:-}" = "Windows" ]; then
  bun run e2e -- --list --reporter=json --project=chromium \
    --grep-invert "$AW_E2E_TIER_EXCLUDE|$AW_E2E_WINDOWS_EXCLUDE" \
    ${DISCOVERY_SPECS[@]+"${DISCOVERY_SPECS[@]}"}
else
  bun run e2e -- --list --reporter=json --project=chromium \
    --grep-invert "$AW_E2E_TIER_EXCLUDE" \
    ${DISCOVERY_SPECS[@]+"${DISCOVERY_SPECS[@]}"}
fi

bun run scripts/ci/plan-e2e-shards.ts \
  --report "$PLAYWRIGHT_JSON_OUTPUT_NAME" --platform "${RUNNER_OS:-macOS}" \
  --tier "$AW_E2E_TIER" \
  --shard="${AW_E2E_SHARD}/${AW_E2E_SHARDS}" --output "$AW_E2E_SHARD_PLAN" \
  --tiers-out "$AW_E2E_SHARD_TIERS_JSON"

if [ "${RUNNER_OS:-}" = "Windows" ]; then
  bun run e2e -- --config=playwright.ci.config.ts \
    --grep-invert "$AW_E2E_TIER_EXCLUDE|$AW_E2E_WINDOWS_EXCLUDE"
else
  bun run e2e -- --config=playwright.ci.config.ts \
    --grep-invert "$AW_E2E_TIER_EXCLUDE"
fi
