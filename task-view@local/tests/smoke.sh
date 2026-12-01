#!/usr/bin/env bash
# Teste automático da Visão de tarefas no GNOME Shell headless. Uso: tests/smoke.sh
# (MODE=ubuntu tests/smoke.sh para o modo/tema da sessão Ubuntu)
# Reinicia o shell de teste (carrega o código atual), abre alguns apps, executa
# o roteiro, verifica o estado interno e salva capturas em tests/.run/.
set -uo pipefail
cd "$(dirname "$0")/.."
T=tests/gshell.sh
TV='Main.extensionManager.lookup("task-view@local").stateObj.taskView'
TB='Main.extensionManager.lookup("taskbar@local").stateObj.taskbar'
BAR="$TB.bars[0]"
C='Main.overview._overview.controls'
STRIP="$TV.strip"
MON='Main.layoutManager.primaryMonitor'
VIEW="$C._workspacesDisplay._workspacesViews[0]"
CUR="$VIEW._workspaces[global.workspace_manager.get_active_workspace_index()]"
fail=0
check() { # descrição, expressão JS que deve dar true
    local r; r=$($T eval "$2" 2>&1)
    if [[ $r == true ]]; then echo "  ok    $1"; else echo "  FALHA $1  ($r)"; fail=1; fi
}
# centro (x y) de um ator dado por expressão JS
xy() { $T eval "(() => { const a = $1; const [x,y] = a.get_transformed_position(); const [w,h] = a.get_transformed_size(); return Math.round(x+w/2)+' '+Math.round(y+h/2); })()" | tr -d '"'; }
rect() { echo "(a => { const [x,y] = a.get_transformed_position(); const [w,h] = a.get_transformed_size(); return {x, y, w, h, r: x + w, b: y + h}; })($1)"; }
clone() { echo "$CUR._windows.find(c => c.metaWindow.get_wm_class()?.toLowerCase().includes('$1'))"; }
show() { $T eval "Main.overview.show(); true" >/dev/null; sleep 1.2; }
hide() { $T eval "Main.overview.hide(); true" >/dev/null; sleep 0.9; }
nvis() { $T eval "$STRIP.visibleWorkspaces().length"; }

$T start >/dev/null || exit 1
$T run gnome-text-editor
$T run gnome-calculator
sleep 1

echo "[abrir pela barra]"
$T click $(xy "$BAR.taskViewButton"); sleep 1.2
check "botão Visão de tarefas abre a visão" "Main.overview.visible && !Main.overview.animationInProgress"
check "dock do GNOME oculto" "!$C.dash.visible"
check "miniaturas do GNOME ocultas" "!$C._thumbnailsBox.visible"
check "busca oculta (padrão: desligada)" "!$C._searchEntryBin.visible"
check "faixa visível, acima da barra" "(() => { const s = $(rect "$STRIP.panel"); return $STRIP.actor.visible && $STRIP.panel.mapped && s.b <= $BAR.get_transformed_position()[1] && s.b > $BAR.get_transformed_position()[1] - 60; })()"
check "faixa centralizada" "(() => { const s = $(rect "$STRIP.panel"); return Math.abs(s.x + s.w / 2 - $MON.width / 2) <= 2; })()"
check "faixa: 1 área + Nova área" "$STRIP.items.length === 1 && $STRIP.items[0].name.text === 'Área de trabalho 1' && !!$STRIP._newItem"
check "área atual destacada" "$STRIP.items[0].actor.has_style_class_name('tv-ws-current')"
check "fundo desfocado do papel de parede" "(() => { const b = $TV.backdrop; return b.actor.visible && b.actor.get_parent() === Main.layoutManager.overviewGroup && !!b._monitors[0].wall.get_effect('tv-blur'); })()"
check "cartão do GNOME transparente" "$CUR._background.opacity === 0"
check "janelas em cartões com título" "$CUR._windows.length === 2 && $CUR._windows.every(c => c._tvCard && c._title.text === c.metaWindow.get_title())"
check "cabeçalho em cima da janela" "(() => { const c = $(clone calc); const h = $(rect "c._tvCard"); const w = $(rect "c.window_container"); return h.y < w.y - 20 && Math.abs(h.x - (w.x - 8)) <= 2; })()"
check "janelas entre o topo e a faixa" "$CUR._windows.every(c => { const r = $(rect "c._tvCard"); return r.y >= 0 && r.b <= $STRIP.panel.get_transformed_position()[1]; })"
$T shot tests/.run/smoke-1-visao.png >/dev/null
$T move $(xy "$(clone calc)"); sleep 0.5
check "hover: X de fechar aparece" "(() => { const c = $(clone calc); return c._overlayShown && c._closeButton.visible && c._tvCard.has_style_pseudo_class('hover'); })()"
check "hover: sem anel de foco do teclado" "!$(clone calc)._tvCard.has_style_pseudo_class('focus')"
$T shot tests/.run/smoke-2-hover.png >/dev/null

echo "[clique numa janela]"
$T click $(xy "$(clone texteditor).window_container"); sleep 1
check "foca a janela e fecha a visão" "!Main.overview.visible && global.display.focus_window?.get_wm_class()?.toLowerCase().includes('texteditor')"

echo "[fechar: Esc e clique no fundo]"
show
$T key Escape; sleep 0.9
check "Esc fecha" "!Main.overview.visible"
show
$T click 30 500; sleep 0.9
check "clique na lateral vazia fecha" "!Main.overview.visible"
show
gap=$($T eval "(() => { const r = $(rect "$CUR"); const s = $(rect "$STRIP.panel"); return Math.round(r.x + r.w / 2) + ' ' + Math.round((r.b + s.y) / 2); })()" | tr -d '"')
$T click $gap; sleep 0.9
check "clique entre as janelas e a faixa fecha" "!Main.overview.visible"

echo "[áreas de trabalho]"
show
$T click $(xy "$STRIP._newItem.button"); sleep 1
check "+ Nova área cria uma área (e vai para ela)" "$STRIP.visibleWorkspaces().length === 2 && global.workspace_manager.get_active_workspace_index() === 1 && Main.overview.visible"
check "faixa mostra as duas áreas" "$STRIP.items.length === 2 && $STRIP.items[1].name.text === 'Área de trabalho 2' && $STRIP.items[1].actor.has_style_class_name('tv-ws-current')"
$T shot tests/.run/smoke-3-nova-area.png >/dev/null
$T move $(xy "$STRIP.items[0].button"); sleep 0.8
check "passar o mouse mostra a área 1" "global.workspace_manager.get_active_workspace_index() === 0"
$T shot tests/.run/smoke-4-hover-area.png >/dev/null
$T move 960 300; sleep 0.8
check "tirar o mouse volta para a área 2" "global.workspace_manager.get_active_workspace_index() === 1 && Main.overview.visible"
check "área vizinha invisível" "$VIEW._workspaces[0].opacity === 0 && !$VIEW._workspaces[0]._container.reactive"

# arrastar a calculadora (área 1) para a área 2 pela faixa
$T move $(xy "$STRIP.items[0].button"); sleep 0.8
from=$(xy "$(clone calc)")
$T drag $from $(xy "$STRIP.items[1].button"); sleep 0.6
check "arrastar janela para outra área" "global.get_window_actors().map(a => a.meta_window).find(w => w.get_wm_class()?.toLowerCase().includes('calc'))?.get_workspace().index() === 1"
$T move 960 300; sleep 0.8

echo "[menu da área: renomear, mover, fechar]"
$T click $(xy "$STRIP.items[0].button") 3; sleep 0.4
check "clique direito abre o menu" "!!$STRIP.menu?.isOpen && $STRIP.menu.actor.has_style_class_name('tv-menu')"
$T shot tests/.run/smoke-5-menu.png >/dev/null
$T click $($T find 'Renomear' | tr -d '"'); sleep 0.3
check "Renomear abre a caixa de texto" "!!$STRIP.items[0].entry && global.stage.key_focus === $STRIP.items[0].entry.clutter_text"
# no shell headless o 1º caractere após focar uma caixa vai para o método de
# entrada; digita um descartável antes
$T type 'x'; $T eval "$STRIP.items[0].entry.set_text(''); true" >/dev/null
$T type 'Trabalho'; $T key Return; sleep 0.4
check "nome salvo nas áreas do GNOME" "new imports.gi.Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'}).get_strv('workspace-names')[0] === 'Trabalho' && $STRIP.items[0].name.text === 'Trabalho'"
check "a visão continua aberta" "Main.overview.visible"
$T click $(xy "$STRIP.items[0].button") 3; sleep 0.4
$T click $($T find 'Mover para a direita' | tr -d '"'); sleep 0.6
check "mover para a direita (nome junto)" "$STRIP.items[1].name.text === 'Trabalho' && $STRIP.items[0].name.text === 'Área de trabalho 1'"
check "depois de mover, a área atual continua visível" "$CUR.opacity === 255 && $VIEW._workspaces.filter(w => w.opacity > 0).length === 1"
$T shot tests/.run/smoke-6-renomeada.png >/dev/null
$T move $(xy "$STRIP.items[1].header"); sleep 0.5
check "X da área aparece ao passar o mouse" "$STRIP.items[1].close.reactive"
$T click $(xy "$STRIP.items[1].close"); sleep 0.8
check "fechar área: janelas vão para a vizinha" "$STRIP.visibleWorkspaces().length === 1 && global.get_window_actors().filter(a => !a.meta_window.is_on_all_workspaces() && !a.meta_window.skip_taskbar).every(a => a.meta_window.get_workspace().index() === 0)"
check "nome removido junto" "new imports.gi.Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'}).get_strv('workspace-names').length === 0"
$T move 960 300; sleep 0.3
$T click $(xy "$STRIP._newItem.button"); sleep 0.8
$T click $(xy "$STRIP.items[0].button"); sleep 1
check "clicar na miniatura vai para a área e fecha" "!Main.overview.visible && global.workspace_manager.get_active_workspace_index() === 0"

echo "[busca]"
show
$T type 'calc'; sleep 0.4
check "desligada: digitar não busca" "!$C._searchController.searchActive && Main.overview.visible"
$T set search type; sleep 0.3
check "ao digitar: caixa invisível antes de digitar" "$C._searchEntryBin.visible && $C._searchEntryBin.opacity === 0"
$T type 'calc'; sleep 0.6
check "ao digitar: busca abre e a caixa aparece" "$C._searchController.searchActive && $C._searchEntryBin.opacity === 255 && $STRIP.actor.opacity === 0"
$T shot tests/.run/smoke-7-busca.png >/dev/null
$T key Escape; sleep 0.5
check "Esc limpa a busca e a faixa volta" "!$C._searchController.searchActive && Main.overview.visible && $STRIP.actor.opacity === 255"
$T set search show; sleep 0.5
check "sempre visível: caixa em cima, janelas abaixo dela" "(() => { const e = $(rect "$C._searchEntryBin"); const w = $(rect "$CUR"); return $C._searchEntryBin.opacity === 255 && $C._searchEntryBin.visible && w.y > e.b; })()"
$T shot tests/.run/smoke-8-busca-visivel.png >/dev/null
$T set search off
hide

echo "[posição da barra]"
for pos in top left right; do
    $T tbset position $pos; sleep 0.6
    show
    case $pos in
    top) cond="(() => { const s = $(rect "$STRIP.panel"); const bar = $(rect "$BAR"); return s.b <= $MON.height && s.b > $MON.height - 60 && $CUR._windows.every(c => $(rect "c._tvCard").y >= bar.b); })()" ;;
    left) cond="(() => { const s = $(rect "$STRIP.panel"); const bar = $(rect "$BAR"); return s.x >= bar.r && s.b > $MON.height - 60 && Math.abs(s.x + s.w / 2 - (bar.r + $MON.width) / 2) <= 2 && $CUR._windows.every(c => $(rect "c._tvCard").x >= bar.r); })()" ;;
    right) cond="(() => { const s = $(rect "$STRIP.panel"); const bar = $(rect "$BAR"); return s.r <= bar.x && s.b > $MON.height - 60 && $CUR._windows.every(c => $(rect "c._tvCard").r <= bar.x); })()" ;;
    esac
    check "barra $pos: faixa embaixo, sem invadir a barra" "$cond"
    $T shot tests/.run/smoke-9-barra-$pos.png >/dev/null
    hide
done
$T tbset auto-hide true; $T tbset position bottom; sleep 0.8
show
check "barra que se oculta: faixa acima dela mesmo sem strut" "(() => { const s = $(rect "$STRIP.panel"); return s.b <= $BAR.get_transformed_position()[1] + 1; })()"
hide
$T tbset auto-hide false; sleep 0.6

echo "[temas e fundo]"
$T set theme light
show
check "tema claro" "Main.layoutManager.overviewGroup.has_style_class_name('tv-light') && $TV.backdrop._monitors[0].light.opacity === 255"
$T shot tests/.run/smoke-10-claro.png >/dev/null
$T set theme dark; sleep 0.3
check "tema escuro" "Main.layoutManager.overviewGroup.has_style_class_name('tv-dark') && !Main.layoutManager.overviewGroup.has_style_class_name('tv-light') && $TV.backdrop._monitors[0].light.opacity === 0"
$T set theme system
$T gset org.gnome.desktop.interface color-scheme prefer-dark
check "sistema escuro → tema escuro" "Main.layoutManager.overviewGroup.has_style_class_name('tv-dark')"
$T gset org.gnome.desktop.interface color-scheme default
check "sistema claro → tema claro" "Main.layoutManager.overviewGroup.has_style_class_name('tv-light')"
$T set accent blue
check "destaque azul" "Main.layoutManager.overviewGroup.has_style_class_name('tv-accent-blue')"
$T set accent system
$T set background dim
check "só escurecido: sem desfoque" "$TV.backdrop.actor.visible && !$TV.backdrop._monitors[0].wall.get_effect('tv-blur')"
$T set background gnome
check "fundo do GNOME: cartão volta" "!$TV.backdrop.actor.visible && $CUR._background.opacity === 255"
$T shot tests/.run/smoke-11-fundo-gnome.png >/dev/null
$T set background blur
check "desfocado de novo" "$TV.backdrop.actor.visible && $CUR._background.opacity === 0 && !!$TV.backdrop._monitors[0].wall.get_effect('tv-blur')"
$T set show-dash true; sleep 0.5
check "dock pode voltar, acima da barra" "(() => { const d = $(rect "$C.dash"); return $C.dash.visible && d.b <= $BAR.get_transformed_position()[1] + 1; })()"
$T set show-dash false; sleep 0.3
$T set window-cards false; sleep 0.8
check "sem cartões: prévia original do GNOME" "$CUR._windows.length > 0 && $CUR._windows.every(c => !c._tvCard)"
$T set window-cards true; sleep 0.8
check "cartões de novo" "$CUR._windows.every(c => !!c._tvCard)"
$T set show-strip false; sleep 0.4
check "faixa pode ser ocultada" "!$STRIP.actor.visible"
$T set show-strip true; sleep 0.4
hide

echo "[desativar / reativar]"
show
$T eval "Main.extensionManager.disableExtension('task-view@local')" >/dev/null; sleep 1
check "layout original de volta" "$C.layout_manager.constructor.name === 'ControlsManagerLayout'"
check "dock, busca e fundo originais" "$C.dash.visible && $C._searchEntryBin.visible && $C._searchEntryBin.opacity === 255 && !Main.layoutManager.overviewGroup.get_children().some(a => a.name === 'tv-backdrop')"
check "classes removidas" "!['tv-overview', 'tv-dark', 'tv-light'].some(c => Main.layoutManager.overviewGroup.has_style_class_name(c))"
check "visão aberta volta ao original" "$CUR._background.opacity === 255 && $CUR._windows.every(c => !c._tvCard) && !$C.get_children().some(a => a.name === 'tvCatcher' || a.name === 'tvStripRoot')"
check "busca do GNOME volta a abrir ao digitar" "!Object.prototype.hasOwnProperty.call($C._searchController, '_shouldTriggerSearch')"
$T shot tests/.run/smoke-12-desativada.png >/dev/null
hide; show
check "reaberta sem a extensão: original" "$CUR._background.opacity === 255 && $VIEW._workspaces.every(w => w.opacity === 255)"
hide
$T eval "Main.extensionManager.enableExtension('task-view@local')" >/dev/null; sleep 1
show
check "reativa sem erro" "!$C.dash.visible && $STRIP.items.length >= 1 && $CUR._windows.every(c => !!c._tvCard)"
hide

errs1=$($T errors)

echo "[dois monitores]"
$T start 1920x1080 1280x720 >/dev/null || exit 1
$T run gnome-calculator
show
check "fundo nos dois monitores" "$TV.backdrop._monitors.length === 2 && $TV.backdrop._monitors[1].group.x === Main.layoutManager.monitors[1].x"
check "faixa no monitor principal" "(() => { const s = $(rect "$STRIP.panel"); return s.r <= $MON.x + $MON.width; })()"
$T shot tests/.run/smoke-13-dois-monitores.png >/dev/null
hide

echo "[erros JS]"
errs=$($T errors)
for e in "$errs1" "$errs"; do
    echo "$e" | sed 's/^/  /'
    [[ $e == "(sem erros JS)" ]] || fail=1
done

echo; [[ $fail == 0 ]] && echo "TUDO OK" || echo "HOUVE FALHAS"
exit $fail
