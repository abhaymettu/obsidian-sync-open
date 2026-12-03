#!/usr/bin/env bash
# Release VERSION: bump manifest, versions.json and package.json, run every check, build,
# commit, tag VERSION (no "v": Obsidian and BRAT match the tag to manifest.json), publish a
# GitHub release with main.js, manifest.json and styles.css, then download them logged out and compare
# each byte for byte with the local build.
#
#   scripts/release.sh 0.1.1
#   NOTES="What changed." scripts/release.sh 0.1.1
#
# Before anything is pushed, the release also stops on:
#   - a commit whose author or committer is not AUTHOR (default: the author of the first commit),
#   - any line in the tree or in history matching a pattern in LEAK_TERMS (a file of
#     case-insensitive extended regexes, one per line, kept outside the repo; default
#     ~/.config/release-leak-terms.txt; LEAK_TERMS=none skips it),
#   - a failing README_CHECK command, if set; it is run with README.md as its argument.
set -euo pipefail
cd "$(dirname "$0")/.."
v=${1:?usage: scripts/release.sh VERSION}
[[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version must be x.y.z" >&2; exit 2; }
[ -z "$(git status --porcelain)" ] || { echo "working tree not clean" >&2; exit 1; }
assets=(main.js manifest.json styles.css)

# Authorship: one identity across history.
author=${AUTHOR:-$(git log --reverse --format='%an <%ae>' | head -1)}
bad=$(git log --format='%an <%ae>%n%cn <%ce>' | sort -u | grep -vxF "$author" || true)
[ -z "$bad" ] || { echo "commits by another identity than $author:" >&2; echo "$bad" >&2; exit 1; }

# Leaks: private terms in the tree or anywhere in history.
leaks=${LEAK_TERMS:-$HOME/.config/release-leak-terms.txt}
if [ "$leaks" != none ]; then
	[ -f "$leaks" ] || { echo "no leak list at $leaks (LEAK_TERMS=none to skip)" >&2; exit 1; }
	hits=$(git grep -n -I -i -E -f "$leaks" $(git rev-list --all) -- . ':!package-lock.json' || true)
	hits+=$(git log --all --format='%H %s%n%b' | grep -n -i -E -f "$leaks" || true)
	[ -z "$hits" ] || { echo "leak patterns matched:" >&2; echo "$hits" | head -20 >&2; exit 1; }
fi

if [ -n "${README_CHECK:-}" ]; then $README_CHECK README.md; fi

if [ "$(node -p 'require("./manifest.json").version')" != "$v" ]; then
	npm version "$v" --no-git-tag-version >/dev/null
	npm_package_version="$v" node version-bump.mjs
fi
npm run check
npm run build

# The build is reproducible: a second build gives the same bytes.
sum=$(sha256sum main.js)
npm run build >/dev/null
[ "$sum" = "$(sha256sum main.js)" ] || { echo "main.js differs between two builds" >&2; exit 1; }

git add manifest.json versions.json package.json package-lock.json
git diff --cached --quiet || git commit -q -m "Release $v"
git tag -a "$v" -m "$v"
# Releases publish main, from whichever local branch holds the commit (a fast-forward, or the push fails).
git push -q origin HEAD:main "$v"
gh release create "$v" "${assets[@]}" --title "$v" --notes "${NOTES:-Release $v.}"

base="$(gh repo view --json url -q .url)/releases/download/$v"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for f in "${assets[@]}"; do
	code=$(curl -s -o "$tmp/$f" -w '%{http_code}' -L "$base/$f")
	echo "$code $base/$f"
	[ "$code" = 200 ] || exit 1
	cmp -s "$f" "$tmp/$f" || { echo "$f: downloaded copy differs from the local build" >&2; exit 1; }
	echo "  sha256 $(sha256sum "$f" | cut -d' ' -f1) matches"
done

# Ask community.obsidian.md to pick up the release now; a no-op where the tool is not installed.
if command -v obsidian-community-rescan >/dev/null; then
	obsidian-community-rescan sync-open || echo "WARN: community.obsidian.md rescan skipped" >&2
fi
