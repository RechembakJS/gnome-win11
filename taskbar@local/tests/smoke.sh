#!/usr/bin/env bash
# Teste automático da barra de tarefas no GNOME Shell headless. Uso: tests/smoke.sh
# Reinicia o shell de teste (carrega o código atual), abre alguns apps, executa
# o roteiro, verifica o estado interno e salva capturas em tests/.run/.
set -uo pipefail
cd "$(dirname "$0")/.."
T=tests/gshell.sh
TB='Main.extensionManager.lookup("taskbar@local").stateObj.taskbar'
BAR="$TB.bars[0]"
SM='Main.extensionManager.lookup("start-menu@local").stateObj._menu'
fail=0
check() { # descrição, expressão JS que deve dar true
    local r; r=$($T eval "$2" 2>&1)
    if [[ $r == true ]]; then echo "  ok    $1"; else echo "  FALHA $1  ($r)"; fail=1; fi
}
# centro (x y) de um ator dado por expressão JS
xy() { $T eval "(() => { const a = $1; const [x,y] = a.get_transformed_position(); const [w,h] = a.get_transformed_size(); return Math.round(x+w/2)+' '+Math.round(y+h/2); })()" | tr -d '"'; }
btn() { echo "$BAR.buttons.find(b => b.app.get_id() === '$1')"; }

$T start >/dev/null || exit 1
$T run gnome-text-editor
$T run gnome-calculator
sleep 1

echo "[barra]"
check "barra embaixo, largura do monitor" "(() => { const m = Main.layoutManager.primaryMonitor; const [x,y] = $BAR.get_transformed_position(); return x === m.x && Math.round(y + $BAR.height) === m.y + m.height && $BAR.width === m.width; })()"
check "barra reserva espaço (strut)" "(() => { const wa = Main.layoutManager.getWorkAreaForMonitor(0); const m = Main.layoutManager.primaryMonitor; return wa.y === m.y && wa.y + wa.height === m.y + m.height - $BAR.height; })()"
check "barra superior do GNOME oculta" "!Main.layoutManager.panelBox.visible"
check "botão Iniciar na barra" "$BAR.startSlot.get_n_children() === 1 && Main.panel.statusArea['start-menu'].get_stage() !== null"
check "relógio, status e data trazidos" "$BAR.clockSlot.contains(Main.panel.statusArea.dateMenu) && $BAR.statusSlot.contains(Main.panel.statusArea.quickSettings)"
check "ícones centralizados" "(() => { const [x] = $BAR._mainBox.get_transformed_position(); const [w] = $BAR._mainBox.get_transformed_size(); return Math.abs(x + w/2 - $BAR.width/2) <= 1; })()"
check "fixados e abertos na barra" "$BAR.buttons.some(b => b.pinned) && !!($(btn org.gnome.Calculator.desktop))"
check "indicador: app em foco (traço largo)" "(() => { const b = $(btn org.gnome.Calculator.desktop); return b.actor.has_style_class_name('tb-focused') && b._dot.width > 10 && b._dot.y > b.actor.height / 2; })()"
check "indicador: app aberto (traço curto)" "(() => { const b = $(btn org.gnome.TextEditor.desktop); return b._dot.visible && !b.actor.has_style_class_name('tb-focused') && b._dot.width < 10; })()"
$T shot tests/.run/smoke-1-barra.png >/dev/null

echo "[clique em app]"
$T click $(xy "$(btn org.gnome.TextEditor.desktop).actor")
check "clique foca a janela" "global.display.focus_window?.get_wm_class()?.toLowerCase().includes('texteditor')"
$T click $(xy "$(btn org.gnome.TextEditor.desktop).actor")
check "clique de novo minimiza" "$(btn org.gnome.TextEditor.desktop).windows[0].minimized"
$T click $(xy "$(btn org.gnome.TextEditor.desktop).actor")
check "e restaura" "!$(btn org.gnome.TextEditor.desktop).windows[0].minimized"

echo "[prévia]"
$T move $(xy "$(btn org.gnome.Calculator.desktop).actor"); sleep 0.8
check "prévia aparece ao passar o mouse" "$TB.previewOpen && $TB._preview.actor.get_n_children() === 1"
check "prévia acima da barra" "(() => { const [, y] = $TB._preview.actor.get_transformed_position(); return y + $TB._preview.actor.height <= $BAR.visibleTop(); })()"
$T shot tests/.run/smoke-2-previa.png >/dev/null
$T move 960 500; sleep 0.6
check "prévia some ao sair" "!$TB.previewOpen"

echo "[menu de contexto]"
$T click $(xy "$(btn org.gnome.Calculator.desktop).actor") 3
check "clique direito abre menu" "$TB.layer.menuOpen"
check "itens alinhados à esquerda" "$TB.layer._menu.get_children().filter(c => c instanceof imports.gi.St.Button).every(b => { const [bx] = b.get_transformed_position(); const [cx] = b.child.get_transformed_position(); return cx - bx <= 16; })"
$T shot tests/.run/smoke-3-contexto.png >/dev/null
$T click $($T find 'Fixar na barra de tarefas' | tr -d '"')
check "fixar na barra" "global.settings.get_strv('favorite-apps').includes('org.gnome.Calculator.desktop')"
$T click $(xy "$(btn org.gnome.Calculator.desktop).actor") 3
$T click $($T find 'Desafixar da barra de tarefas' | tr -d '"')
check "desafixar da barra" "!global.settings.get_strv('favorite-apps').includes('org.gnome.Calculator.desktop')"

echo "[espaço vazio]"
$T click 300 1060 3
check "clique direito no vazio abre menu" "$TB.layer.menuOpen && $TB.layer._menu.get_children().some(b => b.child?.get_children?.()[1]?.text === 'Configurações da barra de tarefas')"
$T shot tests/.run/smoke-4-vazio.png >/dev/null
$T key Escape
check "Esc fecha o menu" "!$TB.layer.menuOpen"

echo "[arrastar para reordenar]"
first=$($T eval "global.settings.get_strv('favorite-apps')[0]" | tr -d "\"'")
from=$(xy "$BAR.buttons.filter(b => b.pinned)[0].actor")
to=$(xy "$BAR.buttons.filter(b => b.pinned)[2].actor")
$T drag $from $to
check "arrastar muda a ordem dos fixados" "global.settings.get_strv('favorite-apps').indexOf('$first') === 2"
check "barra segue a nova ordem" "$BAR.buttons.filter(b => b.pinned)[2].app.get_id() === '$first' && $BAR.buttons.every(b => b.actor.opacity === 255)"

echo "[menu Iniciar]"
$T click $(xy "Main.panel.statusArea['start-menu']")
check "botão Iniciar abre o menu" "$SM.isOpen"
check "menu centralizado" "(() => { const [x] = $SM._menu.get_transformed_position(); const [w] = $SM._menu.get_transformed_size(); const m = Main.layoutManager.primaryMonitor; return Math.abs(x + w/2 - (m.x + m.width/2)) <= 1; })()"
check "menu logo acima da barra" "(() => { const [, y] = $SM._menu.get_transformed_position(); const [, h] = $SM._menu.get_transformed_size(); const gap = $BAR.visibleTop() - (y + h); return gap > 0 && gap <= 24; })()"
$T shot tests/.run/smoke-5-iniciar.png >/dev/null
$T key Escape; $T key Escape

echo "[menus do sistema]"
$T click $(xy "Main.panel.statusArea.quickSettings")
check "status abre acima da barra" "(() => { const m = Main.panel.statusArea.quickSettings.menu; const [, y] = m.actor.get_transformed_position(); return m.isOpen && y + m.actor.height <= $BAR.visibleTop() + 2; })()"
$T shot tests/.run/smoke-6-status.png >/dev/null
$T key Escape
$T click $(xy "Main.panel.statusArea.dateMenu")
check "calendário abre" "Main.panel.statusArea.dateMenu.menu.isOpen"
$T shot tests/.run/smoke-7-calendario.png >/dev/null
$T key Escape

echo "[mostrar área de trabalho]"
$T click $(xy "$BAR._desktopBtn")
check "minimiza tudo" "global.workspace_manager.get_active_workspace().list_windows().filter(w => !w.is_skip_taskbar()).every(w => w.minimized)"
$T click $(xy "$BAR._desktopBtn")
check "restaura" "global.workspace_manager.get_active_workspace().list_windows().some(w => !w.minimized)"

echo "[configurações]"
$T set group-windows false
check "sem agrupar: botão por janela com título" "$BAR.buttons.some(b => b.window && b._label.text.length > 0)"
$T shot tests/.run/smoke-8-sem-agrupar.png >/dev/null
$T set group-windows true
$T set alignment left
check "alinhado à esquerda" "$BAR._mainBox.get_transformed_position()[0] < 40"
$T set alignment center
$T set theme light
check "tema claro" "$BAR.has_style_class_name('tb-light') && $BAR.style.includes('243, 243, 243')"
$T shot tests/.run/smoke-9-claro.png >/dev/null
$T set accent blue
check "destaque azul" "$BAR.has_style_class_name('tb-accent-blue')"
$T set theme dark
check "tema escuro" "$BAR.has_style_class_name('tb-dark')"
$T set bar-height 56; sleep 0.5
check "altura da barra muda e o strut acompanha" "$TB.bars[0].height === 56 && Main.layoutManager.getWorkAreaForMonitor(0).height === Main.layoutManager.primaryMonitor.height - 56"
$T set show-date false
check "data pode ser ocultada" "![...$TB.clocks][0]._date.visible"
$T set show-status false
check "status pode ser ocultado" "!$TB.bars[0].statusSlot.visible"
$T set auto-hide true; sleep 0.3
$T move 960 400; sleep 1.2
check "auto-ocultar esconde a barra e libera o espaço" "$TB.bars[0].isHidden && Main.layoutManager.getWorkAreaForMonitor(0).height === Main.layoutManager.primaryMonitor.height"
$T move 960 1079; sleep 0.6
check "auto-ocultar: volta ao encostar embaixo" "!$TB.bars[0].isHidden"
$T set auto-hide false

echo "[posição e barra flutuante]"
WA="Main.layoutManager.getWorkAreaForMonitor(0)"
MON="Main.layoutManager.primaryMonitor"
$T set show-status true; $T set show-date true
$T set position left; sleep 0.6
check "à esquerda: vertical e reserva espaço" "$TB.bars[0].vertical && $WA.x === $MON.x + $TB.bars[0].width && $TB.bars[0].height === $MON.height"
$T click $(xy "Main.panel.statusArea['start-menu']")
check "à esquerda: menu Iniciar abre ao lado da barra" "(() => { const [x] = $SM._menu.get_transformed_position(); return $SM.isOpen && x >= $TB.bars[0].width; })()"
$T shot tests/.run/smoke-10-esquerda.png >/dev/null
$T key Escape; $T key Escape
$T click $(xy "Main.panel.statusArea.quickSettings")
check "à esquerda: status abre ao lado da barra" "(() => { const m = Main.panel.statusArea.quickSettings.menu; const [x] = m.box.get_transformed_position(); return m.isOpen && x >= $TB.bars[0].width; })()"
$T key Escape
$T click $(xy "$(btn org.gnome.Calculator.desktop).actor") 3
check "à esquerda: menu de contexto ao lado da barra" "$TB.layer.menuOpen && $TB.layer._menu.get_transformed_position()[0] >= $TB.bars[0].width"
$T key Escape
$T set position right; sleep 0.6
check "à direita: reserva espaço" "$WA.x + $WA.width === $MON.x + $MON.width - $TB.bars[0].width"
$T set position top; sleep 0.6
check "em cima: reserva espaço" "$WA.y === $MON.y + $TB.bars[0].height"
$T click $(xy "Main.panel.statusArea['start-menu']")
check "em cima: menu Iniciar abre abaixo da barra" "(() => { const [, y] = $SM._menu.get_transformed_position(); return $SM.isOpen && y >= $TB.bars[0].height; })()"
$T key Escape; $T key Escape
$T set position bottom; $T set edge-margin 12; $T set corner-radius 12; $T set fit-content true; sleep 1
check "flutuante: desgruda da borda" "(() => { const [x, y] = $TB.bars[0].get_transformed_position(); return y + $TB.bars[0].height === $MON.y + $MON.height - 12 && x > $MON.x; })()"
check "flutuante: espaço reservado inclui a distância" "$WA.height === $MON.height - $TB.bars[0].height - 12"
check "do tamanho do conteúdo: centralizada e mais curta" "(() => { const b = $TB.bars[0]; const [x] = b.get_transformed_position(); return b.width < $MON.width / 2 && Math.abs(x + b.width / 2 - $MON.width / 2) <= 1; })()"
check "cantos arredondados" "$TB.bars[0].style.includes('border-radius: 12px') && $TB.bars[0].has_style_class_name('tb-floating')"
$T shot tests/.run/smoke-11-flutuante.png >/dev/null
$T set fit-content false; $T set length 60; sleep 0.6
check "comprimento em %" "Math.abs($TB.bars[0].width - Math.round($MON.width * 0.6)) <= 1"
$T eval "(() => { const s = $TB.settings; ['position','edge-margin','corner-radius','fit-content','length'].forEach(k => s.reset(k)); return true; })()" >/dev/null; sleep 0.6

echo "[visão de tarefas e clima]"
$T set position bottom; $T set alignment center; $T set show-weather true; $T set show-task-view true; sleep 0.5
B0="$TB.bars[0]"
check "Visão de tarefas ao lado do Iniciar" "(() => { const s = $B0.startSlot.get_transformed_position()[0]; const t = $B0.taskViewButton.get_transformed_position()[0]; const a = $B0._appsBox.get_transformed_position()[0]; return s < t && t < a && $B0.taskViewButton.mapped; })()"
$T click $(xy "$B0.taskViewButton"); sleep 0.6
check "Visão de tarefas abre as áreas de trabalho" "Main.overview.visible"
$T click $(xy "$B0.taskViewButton"); sleep 0.6
check "e fecha de novo" "!Main.overview.visible"
check "clima à esquerda com ícones centralizados" "(() => { const w = $B0.weatherSlot; const [x] = w.get_transformed_position(); return w.visible && w.width > 0 && x < 40 && x + w.width < $B0._mainBox.get_transformed_position()[0]; })()"
$T set alignment left; sleep 0.5
check "clima junto da direita com ícones no início" "(() => { const w = $B0.weatherSlot; const [x] = w.get_transformed_position(); const [mx] = $B0._mainBox.get_transformed_position(); const [rx] = $B0._rightBox.get_transformed_position(); return x > mx + $B0._mainBox.width && x + w.width <= rx; })()"
$T set alignment center
$T eval "$TB.settings.set_string('weather-city', 'Curitiba'); $TB.settings.set_double('weather-latitude', -25.42); $TB.settings.set_double('weather-longitude', -49.25); $TB.settings.set_boolean('weather-auto', false); true" >/dev/null
for i in 1 2 3 4 5 6 7 8 9 10; do sleep 1; [[ $($T eval "$TB.weather.status") == '"ready"' ]] && break; done
check "clima carrega (cidade escolhida)" "$TB.weather.status === 'ready' && /^-?[0-9]+°$/.test($TB.weather.current.temp)"
$T click $(xy "$B0.weatherSlot")
check "clique no clima abre o painel com previsão" "$TB.layer.menuOpen && $TB.layer._menu.has_style_class_name('tb-weather-panel')"
$T shot tests/.run/smoke-12-clima.png >/dev/null
$T key Escape
$T set position left; sleep 0.6
check "barra vertical: clima no topo, dentro da barra" "(() => { const w = $TB.bars[0].weatherSlot; const [x, y] = w.get_transformed_position(); return w.height > 0 && y < $TB.bars[0]._mainBox.get_transformed_position()[1] && x >= 0 && x + w.width <= $TB.bars[0].width; })()"
$T set position bottom; sleep 0.5
$T set show-weather false
check "clima pode ser ocultado" "!$TB.bars[0].weatherSlot.visible"
$T set show-task-view false
check "Visão de tarefas pode ser ocultada" "!$TB.bars[0].taskViewSlot.visible"
$T eval "(() => { const s = $TB.settings; ['show-weather','show-task-view','weather-auto','weather-city','weather-latitude','weather-longitude','alignment'].forEach(k => s.reset(k)); return true; })()" >/dev/null; sleep 0.5

echo "[contraste dos ícones de outros apps]"
$T set theme light; $T set tray-contrast true
$T eval '(() => { let C = Main.panel.statusArea.quickSettings.constructor; while (C && C.name !== "PanelMenuButton") C = Object.getPrototypeOf(C); const mk = (role, file) => { const b = new C(0.5, role, true); const i = new imports.gi.St.Icon({gicon: imports.gi.Gio.FileIcon.new(imports.gi.Gio.File.new_for_path(file)), style_class: "system-status-icon appindicator-icon"}); b.add_child(i); Main.panel.addToStatusArea(role, b, 0, "right"); return i; }; global._tw = mk("teste-branco", "'"$PWD"'/tests/tray-white.png"); global._tk = mk("teste-preto", "'"$PWD"'/tests/tray-black.png"); return true; })()' >/dev/null
sleep 3
FX='(i => i.get_effect("tb-tray-contrast")?.enabled ?? false)'
check "tema claro: ícone branco é repintado, preto não" "$FX(global._tw) && !$FX(global._tk)"
$T shot tests/.run/smoke-13-bandeja.png >/dev/null
$T set theme dark; sleep 2
check "tema escuro: ícone preto é repintado, branco não" "!$FX(global._tw) && $FX(global._tk)"
$T set tray-contrast false; sleep 1.5
check "opção desligada não mexe nos ícones" "!$FX(global._tw) && !$FX(global._tk)"
$T eval '(() => { Main.panel.statusArea["teste-branco"].destroy(); Main.panel.statusArea["teste-preto"]?.destroy(); return true; })()' >/dev/null
$T eval "(() => { ['theme', 'tray-contrast'].forEach(k => $TB.settings.reset(k)); return true; })()" >/dev/null; sleep 0.5

echo "[desativar / reativar]"
$T eval "Main.extensionManager.disableExtension('taskbar@local')" >/dev/null; sleep 0.8
check "barra superior volta ao desativar" "Main.layoutManager.panelBox.visible && Main.panel._centerBox.contains(Main.panel.statusArea.dateMenu) && Main.panel._leftBox.contains(Main.panel.statusArea['start-menu']) && Main.panel.statusArea.dateMenu._clockDisplay.visible"
$T eval "Main.extensionManager.enableExtension('taskbar@local')" >/dev/null; sleep 0.8
check "reativa sem erro" "$BAR.startSlot.get_n_children() === 1"

echo "[erros JS]"
errs=$($T errors)
echo "$errs" | sed 's/^/  /'
[[ $errs == "(sem erros JS)" ]] || fail=1

echo; [[ $fail == 0 ]] && echo "TUDO OK" || echo "HOUVE FALHAS"
exit $fail
