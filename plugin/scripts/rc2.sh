#!/bin/sh
# Pin the second host in an isolated tree. No access to a user DSH profile.
# Optional command runs from the temporary plugin folder. Use absolute paths
# for artifacts you want to keep, stdin remains available for --sdk-stdin.
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/plugin"
cd "$here"
cp ../workload.py ../measure.py "$work/"
cp -R adaptive.js index.js index.d.ts headers.js sdk.js tsconfig.json package.json scripts test e2e "$work/plugin/"
cd "$work/plugin"
cp scripts/rc2.lock.json package-lock.json
node --input-type=module -e "
  import fs from 'node:fs'
  const pkg = JSON.parse(fs.readFileSync('package.json'))
  pkg.devDependencies = JSON.parse(fs.readFileSync('package-lock.json')).packages[''].devDependencies
  fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2))
"
npm ci --no-audit --no-fund --ignore-scripts --prefer-offline </dev/null
if [ "$#" -eq 0 ]; then
  npm run check
  npm run --silent replay
else
  "$@"
fi
