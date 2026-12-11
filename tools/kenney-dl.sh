#!/usr/bin/env bash
# usage: kenney-dl.sh <slug> <outdir>   (outdir must be new/empty)
set -euo pipefail
slug="$1"; out="$2"
UA='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
mkdir -p "$out"; cj="$out/.cj"; page="$out/.page.html"
curl -sL -A "$UA" -c "$cj" "https://kenney.nl/assets/$slug" -o "$page"
id=$(grep -oE "data-download-id='[0-9a-f]+'" "$page" | head -1 | cut -d"'" -f2)
url=$(curl -sL -A "$UA" -b "$cj" -e "https://kenney.nl/assets/$slug" -H 'Accept: application/json' "https://kenney.nl/download-link/$id" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).url))')
curl -sL -A "$UA" -o "$out/$slug.zip" "$url"
(cd "$out" && unzip -q -o "$slug.zip" -d x)
echo "$slug: $(du -sh "$out/$slug.zip" | cut -f1)"
