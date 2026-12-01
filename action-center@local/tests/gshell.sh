#!/usr/bin/env bash
# GNOME Shell de teste, headless e isolado, para testar a Central de ações sem logout.
# Carrega action-center@local + taskbar@local + start-menu@local + helper.
# MODE=ubuntu tests/gshell.sh start  → usa o modo/tema da sessão Ubuntu (Yaru, appindicators).
#
# Uso:
#   tests/gshell.sh start [WxH ...] inicia (ou reinicia) o shell de teste (um WxH por monitor)
#   tests/gshell.sh stop            encerra
#   tests/gshell.sh eval 'JS'       roda JS dentro do shell e imprime o resultado
#   tests/gshell.sh shot [arq.png]  captura de tela (padrão tests/.run/shot.png)
#   tests/gshell.sh click X Y [btn] clique (btn 1=esquerdo, 3=direito)
#   tests/gshell.sh move X Y        move o ponteiro (hover)
#   tests/gshell.sh drag X1 Y1 X2 Y2  arrasta com o botão esquerdo
#   tests/gshell.sh key KEYSYM      tecla (ex: Escape, Return, Down, Super_L)
#   tests/gshell.sh combo MOD KEY   atalho com modificador (ex: combo Super_L n)
#   tests/gshell.sh type 'texto'    digita texto
#   tests/gshell.sh open|close      abre/fecha o menu iniciar
#   tests/gshell.sh find 'texto'    coordenadas (centro) do primeiro ator com esse texto
#   tests/gshell.sh set KEY VALOR   muda uma configuração da Central (gsettings)
#   tests/gshell.sh get KEY         lê uma configuração da Central
#   tests/gshell.sh tbset KEY VALOR muda uma configuração da barra de tarefas
#   tests/gshell.sh smset KEY VALOR muda uma configuração do menu Iniciar
#   tests/gshell.sh gset SCHEMA KEY VALOR  muda qualquer configuração dentro do shell de teste
#   tests/gshell.sh gget SCHEMA KEY        lê qualquer configuração dentro do shell de teste
#   tests/gshell.sh notify APP TÍTULO [TEXTO]  envia uma notificação (notify-send) ao shell de teste
#   tests/gshell.sh run CMD...      abre um app dentro do shell de teste
#   tests/gshell.sh prefs           abre a janela de configurações da Central no shell de teste
#   tests/gshell.sh errors          erros JS no log do shell de teste
#   tests/gshell.sh log             log completo
#
# Isolamento: barramento D-Bus, dconf, config e runtime próprios em tests/.run.
# Nada disso altera a sua sessão real.

set -euo pipefail
TESTS="$(cd "$(dirname "$0")" && pwd)"
EXT="$(dirname "$TESTS")"
RUN="$TESTS/.run"
UUID="action-center@local"
TB_UUID="taskbar@local"
TB="$(dirname "$EXT")/$TB_UUID"
SM_UUID="start-menu@local"
SM="$(dirname "$EXT")/$SM_UUID"

pointer_js='(global._tptr ??= global.stage.context.get_backend().get_default_seat().create_virtual_device(imports.gi.Clutter.InputDeviceType.POINTER_DEVICE))'
kbd_js='(global._tkbd ??= global.stage.context.get_backend().get_default_seat().create_virtual_device(imports.gi.Clutter.InputDeviceType.KEYBOARD_DEVICE))'
now='(imports.gi.GLib.get_monotonic_time())'

bus() { cat "$RUN/bus" 2>/dev/null || { echo "shell de teste não está rodando (use: start)" >&2; exit 1; }; }

js() {
    local out
    out=$(gdbus call --address "$(bus)" --dest org.gnome.Shell --object-path /org/gnome/Shell \
        --method org.gnome.Shell.Eval "$1")
    if [[ $out == "(true,"* ]]; then
        out=${out#(true, \'}; echo "${out%\')}"
    else
        echo "ERRO: $out" >&2; return 1
    fi
}

# PIDs de tudo que pertence à sessão de teste (identificados pelo XDG_RUNTIME_DIR isolado)
session_pids() {
    local p
    for p in $(pgrep -u "$USER"); do
        if grep -qz "^XDG_RUNTIME_DIR=$RUN/runtime\$" "/proc/$p/environ" 2>/dev/null; then echo "$p"; fi
    done
    return 0
}

stop() {
    local pids
    pids=$(session_pids)
    if [[ -n $pids ]]; then
        kill $pids 2>/dev/null || true
        for _ in $(seq 1 20); do
            sleep 0.25
            [[ -z $(session_pids) ]] && break
        done
        pids=$(session_pids)
        [[ -n $pids ]] && kill -9 $pids 2>/dev/null || true
    fi
    # o xdg-document-portal monta um FUSE em runtime/doc
    if mountpoint -q "$RUN/runtime/doc" 2>/dev/null; then
        fusermount3 -u "$RUN/runtime/doc" 2>/dev/null || fusermount3 -uz "$RUN/runtime/doc" 2>/dev/null || fusermount -uz "$RUN/runtime/doc" 2>/dev/null || true
    fi
    rm -f "$RUN/pid" "$RUN/bus"
}

start() {
    local size=${1:-1920x1080} monitors="" m
    for m in "${@:-1920x1080}"; do monitors+=" --virtual-monitor $m"; done
    stop
    rm -rf "$RUN"
    mkdir -p "$RUN"/{config,cache,runtime,data/gnome-shell/extensions,data/applications}
    chmod 700 "$RUN/runtime"
    ln -s "$EXT" "$RUN/data/gnome-shell/extensions/$UUID"
    ln -s "$TESTS/helper" "$RUN/data/gnome-shell/extensions/test-helper@local"
    local exts="'$UUID', 'test-helper@local'"
    if [[ -d $TB ]]; then
        ln -s "$TB" "$RUN/data/gnome-shell/extensions/$TB_UUID"
        exts="$exts, '$TB_UUID'"
    fi
    if [[ -d $SM ]]; then
        ln -s "$SM" "$RUN/data/gnome-shell/extensions/$SM_UUID"
        exts="$exts, '$SM_UUID'"
    fi
    # Apps do usuário e arquivos recentes (cópia, só leitura na prática)
    cp -r "$HOME/.local/share/applications/." "$RUN/data/applications/" 2>/dev/null || true
    cp "$HOME/.local/share/recently-used.xbel" "$RUN/data/" 2>/dev/null || true

    # Configuração inicial do dconf isolado
    {
        echo "[org/gnome/shell]"
        echo "enabled-extensions=[$exts]"
        echo "disable-user-extensions=false"
        echo "disabled-extensions=$(gsettings get org.gnome.shell disabled-extensions)"
        echo "welcome-dialog-last-shown-version='999'"
        echo "favorite-apps=$(gsettings get org.gnome.shell favorite-apps)"
        echo
        echo "[org/gnome/desktop/interface]"
        echo "enable-animations=true"
        echo "color-scheme=$(gsettings get org.gnome.desktop.interface color-scheme)"
        echo "accent-color=$(gsettings get org.gnome.desktop.interface accent-color)"
        echo "clock-format=$(gsettings get org.gnome.desktop.interface clock-format)"
        echo
        echo
        echo "[org/gnome/desktop/notifications]"
        echo "show-banners=true"
        echo
        dconf dump /org/gnome/shell/extensions/start-menu/ \
            | sed 's|^\[/\]|[org/gnome/shell/extensions/start-menu]|'
        echo
        dconf dump /org/gnome/shell/extensions/taskbar/ \
            | sed 's|^\[/\]|[org/gnome/shell/extensions/taskbar]|'
        echo
        dconf dump /org/gnome/shell/extensions/action-center/ \
            | sed 's|^\[/\]|[org/gnome/shell/extensions/action-center]|'
    } > "$RUN/seed.ini"

    (
        unset WAYLAND_DISPLAY DISPLAY DBUS_SESSION_BUS_ADDRESS
        export XDG_CONFIG_HOME="$RUN/config" XDG_CACHE_HOME="$RUN/cache" \
               XDG_DATA_HOME="$RUN/data" XDG_RUNTIME_DIR="$RUN/runtime" \
               XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=GNOME \
               GIO_USE_VFS=local GVFS_DISABLE_FUSE=1
        exec dbus-run-session -- bash -c '
            echo "$DBUS_SESSION_BUS_ADDRESS" > "'"$RUN"'/bus.tmp"
            dconf load / < "'"$RUN"'/seed.ini"
            exec gnome-shell '"${MODE:+--mode=$MODE}"' --headless --wayland --no-x11 --force-animations '"$monitors"
    ) > "$RUN/shell.log" 2>&1 &
    echo $! > "$RUN/pid"

    # Espera o shell responder no D-Bus
    for _ in $(seq 1 60); do
        sleep 0.5
        if [[ -f $RUN/bus.tmp ]] && gdbus call --address "$(cat "$RUN/bus.tmp")" --dest org.gnome.Shell \
            --object-path /org/gnome/Shell --method org.gnome.Shell.Eval '1' 2>/dev/null | grep -q true; then
            mv "$RUN/bus.tmp" "$RUN/bus"
            sleep 1.5   # deixa as extensões terminarem de montar a barra
            # cria os dispositivos virtuais e "aquece" o ponteiro (o 1º movimento
            # de um dispositivo novo chega atrasado e faria o 1º clique errar o alvo)
            js "$kbd_js; $pointer_js.notify_absolute_motion($now, 300, 300)" >/dev/null
            sleep 0.3; move 301 301; click 960 200; move 960 540
            js "Main.messageTray.getSources().forEach(s => s.destroy())" >/dev/null  # aviso de unsafe mode
            echo "shell de teste pronto ($size). Estado da extensão: $(js "Main.extensionManager.lookup('$UUID')?.state")"
            errors || true
            return 0
        fi
    done
    echo "falhou ao iniciar; veja $RUN/shell.log" >&2
    tail -20 "$RUN/shell.log" >&2
    exit 1
}

errors() {
    grep -nE "JS ERROR|JS WARNING|Error|error:|$UUID|$TB_UUID|$SM_UUID" "$RUN/shell.log" \
        | grep -vE "tilingshell|downloading update|geolocation|control socket|DING:" || echo "(sem erros JS)"
}

move() { js "$pointer_js.notify_absolute_motion($now, $1, $2)" >/dev/null; sleep 0.15; }

click() {
    local btn=${3:-1}
    move "$1" "$2"
    js "$pointer_js.notify_button($now, $btn, imports.gi.Clutter.ButtonState.PRESSED)" >/dev/null
    sleep 0.08
    js "$pointer_js.notify_button($now, $btn, imports.gi.Clutter.ButtonState.RELEASED)" >/dev/null
    sleep 0.35
}

drag() {
    local i x y
    move "$1" "$2"
    js "$pointer_js.notify_button($now, 1, imports.gi.Clutter.ButtonState.PRESSED)" >/dev/null
    for i in $(seq 1 12); do
        x=$(( $1 + ($3 - $1) * i / 12 )); y=$(( $2 + ($4 - $2) * i / 12 ))
        js "$pointer_js.notify_absolute_motion($now, $x, $y)" >/dev/null; sleep 0.05
    done
    sleep 0.3
    js "$pointer_js.notify_button($now, 1, imports.gi.Clutter.ButtonState.RELEASED)" >/dev/null
    sleep 0.6
}

key() {
    local ks="imports.gi.Clutter.KEY_$1"
    js "$kbd_js.notify_keyval($now, $ks, imports.gi.Clutter.KeyState.PRESSED)" >/dev/null
    js "$kbd_js.notify_keyval($now, $ks, imports.gi.Clutter.KeyState.RELEASED)" >/dev/null
    sleep 0.25
}

combo() {
    local m="imports.gi.Clutter.KEY_$1" k="imports.gi.Clutter.KEY_$2"
    js "$kbd_js.notify_keyval($now, $m, imports.gi.Clutter.KeyState.PRESSED)" >/dev/null
    sleep 0.05
    js "$kbd_js.notify_keyval($now, $k, imports.gi.Clutter.KeyState.PRESSED)" >/dev/null
    js "$kbd_js.notify_keyval($now, $k, imports.gi.Clutter.KeyState.RELEASED)" >/dev/null
    sleep 0.05
    js "$kbd_js.notify_keyval($now, $m, imports.gi.Clutter.KeyState.RELEASED)" >/dev/null
    sleep 0.5
}

type_text() {
    local s=$1 i ch
    for ((i = 0; i < ${#s}; i++)); do
        ch=${s:i:1}
        js "{const k=imports.gi.Clutter.unicode_to_keysym(${ch@Q}.codePointAt(0)); $kbd_js.notify_keyval($now,k,imports.gi.Clutter.KeyState.PRESSED); $kbd_js.notify_keyval($now,k,imports.gi.Clutter.KeyState.RELEASED)}" >/dev/null
    done
    sleep 0.3
}

shot() {
    local f=${1:-$RUN/shot.png}
    [[ $f = /* ]] || f="$PWD/$f"
    gdbus call --address "$(bus)" --dest org.gnome.Shell --object-path /org/gnome/Shell/Screenshot \
        --method org.gnome.Shell.Screenshot.Screenshot false false "$f" >/dev/null
    echo "$f"
}

find_actor() {
    js "(() => {
        const want = ${1@Q};
        const walk = a => {
            if (a.visible === false) return null;
            if ((a.text ?? '') === want || (a instanceof imports.gi.St.Label && a.text === want)) {
                const [x, y] = a.get_transformed_position(); const [w, h] = a.get_transformed_size();
                return Math.round(x + w / 2) + ' ' + Math.round(y + h / 2);
            }
            for (const c of a.get_children()) { const r = walk(c); if (r) return r; }
            return null;
        };
        return walk(global.stage) ?? 'nao encontrado';
    })()"
}

in_session() {
    env -u DISPLAY DBUS_SESSION_BUS_ADDRESS="$(bus)" XDG_CONFIG_HOME="$RUN/config" XDG_CACHE_HOME="$RUN/cache" \
        XDG_DATA_HOME="$RUN/data" XDG_RUNTIME_DIR="$RUN/runtime" WAYLAND_DISPLAY=wayland-0 \
        GSETTINGS_SCHEMA_DIR="$EXT/schemas:$TB/schemas:$SM/schemas" "$@"
}

cmd=${1:-}; shift || true
case $cmd in
    start) start "$@" ;;
    stop) stop; echo parado ;;
    eval) js "$1" ;;
    shot) shot "${1:-}" ;;
    click) click "$@" ;;
    move) move "$@" ;;
    drag) drag "$@" ;;
    key) key "$1" ;;
    combo) combo "$1" "$2" ;;
    type) type_text "$1" ;;
    open) js "Main.extensionManager.lookup('$SM_UUID').stateObj._menu.open(0)" >/dev/null; sleep 0.4 ;;
    close) js "Main.extensionManager.lookup('$SM_UUID').stateObj._menu.close()" >/dev/null; sleep 0.3 ;;
    find) find_actor "$1" ;;
    set) in_session gsettings set org.gnome.shell.extensions.action-center "$1" "$2"; sleep 0.4 ;;
    get) in_session gsettings get org.gnome.shell.extensions.action-center "$1" ;;
    tbset) in_session gsettings set org.gnome.shell.extensions.taskbar "$1" "$2"; sleep 0.6 ;;
    gset) in_session gsettings set "$1" "$2" "$3"; sleep 0.4 ;;
    gget) in_session gsettings get "$1" "$2" ;;
    notify) in_session notify-send -a "$1" "$2" "${3:-}"; sleep 0.3 ;;
    smset) in_session gsettings set org.gnome.shell.extensions.start-menu "$1" "$2"; sleep 0.4 ;;
    run) (in_session setsid "$@" >>"$RUN/apps.log" 2>&1 &); sleep 2 ;;
    prefs) in_session gnome-extensions prefs "$UUID"; sleep 2.5 ;;
    errors) errors ;;
    log) cat "$RUN/shell.log" ;;
    *) sed -n '2,20p' "$0"; exit 1 ;;
esac
