#!/usr/bin/env bash
# Copy the built plugin into one or more vaults and turn it on.
#
#   scripts/install-local.sh VAULT [HOST:VAULT]...
#
# VAULT is a local vault folder; HOST:VAULT is a vault on another machine, reached with ssh.
# The vault's community-plugins.json is backed up once, to community-plugins.json.sync-open-bak.
# A running Obsidian picks the change up after a reload ("Reload app without saving").
set -euo pipefail
cd "$(dirname "$0")/.."
[ $# -gt 0 ] || { echo "usage: $0 VAULT [HOST:VAULT]..." >&2; exit 2; }
for f in main.js manifest.json styles.css; do [ -f "$f" ] || { echo "missing $f: run npm run build" >&2; exit 1; }; done
id=$(node -p 'require("./manifest.json").id')

enable_py='
import json, os, sys, shutil
cfg, pid = sys.argv[1], sys.argv[2]
path = os.path.join(cfg, "community-plugins.json")
lst = json.load(open(path)) if os.path.exists(path) else []
bak = path + ".sync-open-bak"
if os.path.exists(path) and not os.path.exists(bak):
    shutil.copy2(path, bak)
if pid not in lst:
    lst.append(pid)
open(path, "w").write(json.dumps(lst, indent=2) + "\n")
print(path, "->", len(lst), "plugins,", pid, "enabled")
'

for t in "$@"; do
	if [[ "$t" == *:* && ! -d "$t" ]]; then
		host=${t%%:*}; vault=${t#*:}
		ssh "$host" "mkdir -p \"$vault/.obsidian/plugins/$id\""
		scp -q main.js manifest.json styles.css "$host:$vault/.obsidian/plugins/$id/"
		ssh "$host" "python3 -c '$enable_py' \"$vault/.obsidian\" \"$id\""
	else
		mkdir -p "$t/.obsidian/plugins/$id"
		cp main.js manifest.json styles.css "$t/.obsidian/plugins/$id/"
		python3 -c "$enable_py" "$t/.obsidian" "$id"
	fi
	echo "installed $id $(node -p 'require("./manifest.json").version') in $t"
done
