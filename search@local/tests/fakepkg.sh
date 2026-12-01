#!/usr/bin/env bash
# FALSO flatpak/snap/apt-cache/dpkg-query/pkexec para os testes (nada é instalado).
# O shell de teste recebe SEARCH_FAKE_PKG=este script; cada chamada vai para fakepkg.log.
LOG="$(dirname "$0")/.run/fakepkg.log"
echo "$*" >> "$LOG"
case "$1 $2" in
    "flatpak list") echo "org.gnome.Calculator" ;;
    "flatpak search") printf 'org.gimp.GIMP\tGIMP\tGNU Image Manipulation Program\t3.0.4\tflathub\norg.gnome.Calculator\tCalculator\tPerform calculations\t48.1\tflathub\n' ;;
    "flatpak install")
        for p in 10 45 80 100; do echo "Instalando org.gimp.GIMP… $p%"; sleep 0.4; done
        echo "Installation complete." ;;
    "snap list") printf 'Name      Version  Rev  Tracking  Publisher  Notes\nfirefox   1        1    latest    mozilla    -\n' ;;
    "snap find") printf 'Name  Version  Publisher        Notes  Summary\ngimp  3.0.4    snapcrafters**   -      GNU Image Manipulation Program\n' ;;
    "snap install") echo "gimp 3.0.4 instalado" ;;
    "apt-cache search") printf 'gimp - GNU Image Manipulation Program\nlibgimp3.0-dev - dev files\n' ;;
    "dpkg-query -W") ;;
    "pkexec apt-get") echo "Error executing command as another user: Not authorized"; exit 126 ;;
    *) echo "fakepkg: comando inesperado: $*" >&2; exit 2 ;;
esac
