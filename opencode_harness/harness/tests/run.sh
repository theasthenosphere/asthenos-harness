#!/usr/bin/env bash
# harness test runner — plugin smoke suite (behavioral, ~3s, no network)
set -ue
cd "$(dirname "$0")/.."
node tests/smoke.mjs
