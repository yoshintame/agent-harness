# shellcheck shell=bash

heavy_prefilter() {
  local re='test|tst|tsc|tsgo|lint|vite|storybook|hk|build|check|type|clippy|cargo|docker|(^|[^[:alnum:]_.:/-])t([^[:alnum:]_.:/-]|$)'
  [[ "$1" =~ $re ]]
}
