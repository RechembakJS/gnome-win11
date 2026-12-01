#!/usr/bin/env bash
# Gera pacotes em dist/: um .zip por extensão (instalável com
# "gnome-extensions install arquivo.zip") e o código completo em .tar.gz.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf dist && mkdir dist
for uuid in $(python3 -c "import json;print(' '.join(e['uuid'] for e in json.load(open('extensions.json'))['extensions']))"); do
    extra=()
    for f in "$uuid"/*; do
        n=$(basename "$f")
        case $n in extension.js|metadata.json|stylesheet.css|prefs.js|schemas|tests) ;; *) extra+=(--extra-source="$n") ;; esac
    done
    (cd "$uuid" && gnome-extensions pack --force --schema="schemas/$(python3 -c "import json;print(json.load(open('metadata.json'))['settings-schema'])").gschema.xml" "${extra[@]}" -o ../dist .) >/dev/null
    echo "dist/$uuid.shell-extension.zip"
done
tar --exclude='*/tests' --exclude='./dist' --exclude='*/gschemas.compiled' --transform 's|^\.|gnome-win11|' -czf dist/gnome-win11.tar.gz \
    ./extensions.json ./install.sh ./hub $(python3 -c "import json;print(' '.join('./'+e['uuid'] for e in json.load(open('extensions.json'))['extensions']))")
echo dist/gnome-win11.tar.gz
