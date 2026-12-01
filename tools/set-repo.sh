#!/usr/bin/env bash
# Define o repositório do GitHub (DONO/NOME) no instalador e no hub.
#   tools/set-repo.sh fulano/gnome-win11
set -euo pipefail
[[ ${1:-} == */* ]] || { echo "uso: $0 DONO/NOME" >&2; exit 1; }
cd "$(dirname "$0")/.."
python3 - "$1" <<'PY'
import json, sys
repo = sys.argv[1]
m = json.load(open('extensions.json'))
# troca o valor atual (e o marcador original) pelo novo, exatamente
olds = {m.get('repo', ''), 'SEU_USUARIO/gnome-win11'} - {'', repo}
m['repo'] = repo
json.dump(m, open('extensions.json', 'w'), indent=2, ensure_ascii=False); open('extensions.json', 'a').write('\n')
for f in ['install.sh', 'README.md']:
    s = open(f).read()
    for o in olds:
        s = s.replace(o, repo)
    open(f, 'w').write(s)
print('repositório definido:', repo)
PY
