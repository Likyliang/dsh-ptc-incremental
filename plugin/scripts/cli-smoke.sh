#!/bin/sh
# Run only against an isolated, fresh profile. No model or chat is requested.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
version=$(node -p "require(process.argv[1]).version" "$here/../package.json")
bundle=${1:-"$here/../../dsh-ptc-incremental-$version.tgz"}
case "$bundle" in
  /*) ;;
  *) bundle="$PWD/$bundle" ;;
esac
test -f "$bundle"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export DSH_HOME="$work/dsh" DSH_TELEMETRY_DISABLED=1
cd "$work"
cp "$here/probe.mjs" ./probe.mjs
cat > probe.yml <<'YAML'
- id: tool-registry-native
  disabled: true
- id: tool-registry-ptc
  disabled: false
- insert:
    - id: ptc-assembly-probe
      name: ./probe.mjs
YAML
dsh plugin --profile kv-check add "$bundle"
dsh --profile kv-check --dump-config | grep -F dsh-ptc-incremental
dsh --profile kv-check --patch "$work/probe.yml" > "$work/result.txt"
grep -F 'PTC-SMOKE ' "$work/result.txt"
