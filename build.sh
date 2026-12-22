#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
node lint.js
node test.js

OUT="tts-for-math.xpi"
rm -f "$OUT"
zip -q -r "$OUT" \
	manifest.json \
	bootstrap.js \
	styles.js \
	lexicon.js \
	formulas.js \
	sprites.js \
	providers.js \
	cache.js \
	prefs.xhtml \
	prefs.js \
	prefs.css \
	icon.svg

echo "Built $OUT ($(wc -c < "$OUT" | tr -d ' ') bytes)"
