#!/usr/bin/env bash
# Instalador do Win11 Hub (extensões estilo Windows 11 para o GNOME).
#
#   curl -fsSL https://raw.githubusercontent.com/RechembakJS/gnome-win11/main/install.sh | bash
#   ... | bash -s -- --all      instala e ativa todas as extensões direto
#
# Tudo fica na sua pasta de usuário (sem sudo):
#   ~/.local/share/win11-hub        código do hub e das extensões
#   ~/.local/bin/win11-hub          comando
#   ~/.local/share/applications     atalho "Win11 Hub" no menu de apps
# Para testar com uma cópia local:  WIN11_SOURCE=/caminho/arquivo.tar.gz ./install.sh
set -euo pipefail

REPO="${WIN11_REPO:-RechembakJS/gnome-win11}"
BRANCH="${WIN11_BRANCH:-main}"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/win11-hub"
BIN="$HOME/.local/bin"
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICONS="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps"

say()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mErro:\033[0m %s\n' "$*" >&2; exit 1; }

ALL=0
for a in "$@"; do [[ $a == --all ]] && ALL=1; done

# ---- verificações
for c in gjs tar glib-compile-schemas; do
    command -v "$c" >/dev/null || die "falta o programa '$c' (no Ubuntu: sudo apt install gjs libglib2.0-bin tar)"
done
if command -v gnome-shell >/dev/null; then
    ver=$(gnome-shell --version | grep -oE '[0-9]+' | head -1)
    (( ver >= 50 )) || warn "GNOME Shell $ver detectado; as extensões foram feitas para o GNOME 50+."
else
    warn "GNOME Shell não encontrado; o hub instala, mas as extensões só funcionam no GNOME."
fi
gjs -c "imports.gi.versions.Adw='1'; imports.gi.Adw" 2>/dev/null || die "falta a libadwaita (no Ubuntu: sudo apt install gir1.2-adw-1)"

# ---- baixa o código
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
if [[ -n ${WIN11_SOURCE:-} ]]; then
    say "Usando código local: $WIN11_SOURCE"
    if [[ -d $WIN11_SOURCE ]]; then
        cp -r "$WIN11_SOURCE/." "$TMP/src"
    else
        mkdir "$TMP/src" && tar -xzf "$WIN11_SOURCE" -C "$TMP/src" --strip-components=1
    fi
else
    [[ $REPO == SEU_USUARIO/* ]] && die "o repositório ainda não foi configurado (rode tools/set-repo.sh)"
    url="https://codeload.github.com/$REPO/tar.gz/refs/heads/$BRANCH"
    say "Baixando $REPO ($BRANCH)…"
    mkdir "$TMP/src"
    if command -v curl >/dev/null; then
        curl -fsSL "$url" | tar -xz -C "$TMP/src" --strip-components=1
    else
        wget -qO- "$url" | tar -xz -C "$TMP/src" --strip-components=1
    fi
fi
[[ -f $TMP/src/extensions.json && -f $TMP/src/hub/win11-hub.js ]] || die "o pacote baixado não parece o Win11 Hub"
rm -rf "$TMP/src"/*/tests

# ---- instala o hub
say "Instalando em $DEST"
mkdir -p "$(dirname "$DEST")" "$BIN" "$APPS" "$ICONS"
rm -rf "$DEST.old"
[[ -d $DEST ]] && mv "$DEST" "$DEST.old"
mv "$TMP/src" "$DEST"
touch "$DEST/.installed"
rm -rf "$DEST.old"

cat > "$BIN/win11-hub" <<EOS
#!/bin/sh
exec gjs -m "$DEST/hub/win11-hub.js" "\$@"
EOS
chmod +x "$BIN/win11-hub" "$DEST/hub/win11-hub.js"
sed "s|@BIN@|$BIN/win11-hub|" "$DEST/hub/io.github.win11hub.Hub.desktop.in" > "$APPS/io.github.win11hub.Hub.desktop"
cp "$DEST/hub/icons/hicolor/scalable/apps/io.github.win11hub.Hub.svg" "$ICONS/"
command -v update-desktop-database >/dev/null && update-desktop-database "$APPS" >/dev/null 2>&1 || true
gtk-update-icon-cache -q "${ICONS%/scalable/apps}" >/dev/null 2>&1 || true

if (( ALL )); then
    say "Instalando e ativando todas as extensões…"
    "$BIN/win11-hub" --install-all
else
    say "Pronto! Abra o \"Win11 Hub\" no menu de aplicativos (ou rode: win11-hub)."
    if [[ -n ${WAYLAND_DISPLAY:-}${DISPLAY:-} ]]; then
        (setsid "$BIN/win11-hub" >/dev/null 2>&1 &) || true
    fi
fi
