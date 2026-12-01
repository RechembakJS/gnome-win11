#!/usr/bin/env bash
# Teste automático da Central de ações no GNOME Shell headless. Uso: tests/smoke.sh
# (MODE=ubuntu tests/smoke.sh testa com o tema Yaru, como na sessão Ubuntu.)
# Reinicia o shell de teste (carrega o código atual), gera notificações, executa
# o roteiro, verifica o estado interno e salva capturas em tests/.run/.
set -uo pipefail
cd "$(dirname "$0")/.."
T=tests/gshell.sh
AC='Main.extensionManager.lookup("action-center@local").stateObj.actionCenter'
TB='Main.extensionManager.lookup("taskbar@local").stateObj.taskbar'
BAR="$TB.bars[0]"
QS='Main.panel.statusArea.quickSettings'
DM='Main.panel.statusArea.dateMenu'
MON='Main.layoutManager.primaryMonitor'
GAP=12
fail=0
check() { # descrição, expressão JS que deve dar true
    local r; r=$($T eval "$2" 2>&1)
    if [[ $r == true ]]; then echo "  ok    $1"; else echo "  FALHA $1  ($r)"; fail=1; fi
}
# centro (x y) de um ator dado por expressão JS
xy() { $T eval "(() => { const a = $1; const [x,y] = a.get_transformed_position(); const [w,h] = a.get_transformed_size(); return Math.round(x+w/2)+' '+Math.round(y+h/2); })()" | tr -d '"'; }
# retângulo [x, y, w, h] do cartão visível de um painel
rect() { echo "(() => { const b = $1.menu.box; const [x,y] = b.get_transformed_position(); const [w,h] = b.get_transformed_size(); return [x,y,w,h].map(Math.round); })()"; }
# painel colado na barra, do lado de dentro, a GAP px dela
glued() { # menu, lado
    echo "(() => { const [x,y,w,h] = $(rect "$1"); const b = $BAR; const [bx,by] = b.get_transformed_position(); const [bw,bh] = b.get_transformed_size(); const m = $MON;
        const near = (a, c) => Math.abs(a - c) <= 2;
        switch ('$2') {
        case 'bottom': return near(y + h, by - $GAP) && near(x + w, m.x + m.width - $GAP);
        case 'top': return near(y, by + bh + $GAP) && near(x + w, m.x + m.width - $GAP);
        case 'left': return near(x, bx + bw + $GAP) && y >= m.y && y + h <= m.y + m.height;
        case 'right': return near(x + w, bx - $GAP) && y >= m.y && y + h <= m.y + m.height;
        } })()"
}
tile() { echo "$QS.menu._grid.get_children().find(c => c.constructor.name === '$1')"; }
plate() { echo "$(tile "$1").child.get_first_child()"; }

$T start >/dev/null || exit 1
$T notify "Calendário" "Reunião às 15h" "Sala 3 — planejamento do trimestre"
$T notify "Calendário" "Lembrete" "Enviar o relatório até sexta"
$T notify "Arquivos" "Cópia concluída" "12 arquivos copiados para Documentos"
sleep 5   # os banners somem

echo "[central de notificações]"
check "extensão ativa com os dois painéis" "Object.keys($AC.skins).sort().join() === 'nc,qs'"
$T click $(xy "$DM")
check "clique no relógio abre a central" "$DM.menu.isOpen && $DM.menu.actor.has_style_class_name('ac-nc')"
check "colada na barra (embaixo, canto direito)" "$(glued "$DM" bottom)"
check "notificações empilhadas acima do calendário" "(() => { const l = $DM._messageList, c = $DM._calendar.get_parent(); return l.get_transformed_position()[1] + l.height <= c.get_transformed_position()[1] && $DM._messageList.get_parent().orientation === 1; })()"
check "3 notificações na lista" "$DM._messageList._messageView.get_n_children ? !$DM._messageList._placeholder.visible : false"
check "cabeçalho com Não perturbe e Limpar tudo" "$AC.skins.nc._header.mapped && $AC.skins.nc._clear.visible"
$T shot tests/.run/smoke-1-central.png >/dev/null
$T key Escape
check "Esc fecha" "!$DM.menu.isOpen"

echo "[configurações rápidas]"
$T click $(xy "$QS")
check "clique no status abre as configurações rápidas" "$QS.menu.isOpen && $QS.menu.actor.has_style_class_name('ac-qs')"
check "colada na barra (embaixo, canto direito)" "$(glued "$QS" bottom)"
check "blocos em 3 colunas" "(() => { const t = $QS.menu._grid.get_children().filter(c => c.has_style_class_name?.('ac-tile') && c.visible); const ys = t.slice(0, 3).map(c => Math.round(c.get_transformed_position()[1])); return $QS.menu._grid.layout_manager.nColumns === 3 && t.length >= 3 && ys[0] === ys[1] && ys[1] === ys[2]; })()"
check "nome embaixo da placa" "[...$AC.skins.qs._tiles.values()].filter(r => r.plate.mapped).every(r => r.name.get_transformed_position()[1] >= r.plate.get_transformed_position()[1] + r.plate.height)"
check "rodapé (bateria/configurações) por último, com o lápis" "(() => { const vis = $QS.menu._grid.get_children().filter(c => c.visible && c !== $QS.menu._grid.layout_manager._overlay); const last = vis.at(-1); return last.has_style_class_name('ac-footer') && $AC.skins.qs._edit.mapped; })()"
$T shot tests/.run/smoke-2-rapidas.png >/dev/null
$T click 300 300
check "clique fora fecha" "!$QS.menu.isOpen"

echo "[botões mudam o estado real]"
IFACE='new (imports.gi.Gio.Settings)({schema_id: "org.gnome.desktop.interface"})'
NOTIF='new (imports.gi.Gio.Settings)({schema_id: "org.gnome.desktop.notifications"})'
scheme0=$($T eval "$IFACE.get_string('color-scheme')")
$T click $(xy "$QS")
$T click $(xy "$(plate DarkModeToggle)")
check "Modo escuro alterna color-scheme" "$IFACE.get_string('color-scheme') !== $scheme0"
check "placa acesa conforme o estado" "$(plate DarkModeToggle).has_style_class_name('ac-on') === ($IFACE.get_string('color-scheme') === 'prefer-dark')"
sleep 1
check "painel continua aberto depois de alternar o Modo escuro" "$QS.menu.isOpen"
check "e já com as cores do tema novo" "$QS.menu.actor.has_style_class_name($IFACE.get_string('color-scheme') === 'prefer-dark' ? 'ac-dark' : 'ac-light')"
$T shot tests/.run/smoke-3a-modo-escuro.png >/dev/null
$T click $(xy "$(plate DarkModeToggle)")
check "Modo escuro volta" "$IFACE.get_string('color-scheme') === $scheme0"
sleep 1
check "painel continua aberto ao voltar" "$QS.menu.isOpen"
$T click $(xy "$(plate DoNotDisturbToggle)")
check "Não perturbe desliga os banners (show-banners)" "!$NOTIF.get_boolean('show-banners')"
check "placa do Não perturbe acesa" "$(plate DoNotDisturbToggle).has_style_class_name('ac-on')"
$T shot tests/.run/smoke-3-ligados.png >/dev/null
$T click $(xy "$(plate DoNotDisturbToggle)")
check "Não perturbe volta" "$NOTIF.get_boolean('show-banners')"

echo "[menu de energia]"
# no shell headless não há permissão para desligar: o botão fica oculto; força aparecer
SHUT="$QS.menu._grid.get_children().find(c => c.has_style_class_name?.('ac-footer')).child.get_children().find(c => c.constructor.name === 'ShutdownItem')"
$T eval "(() => { const s = $SHUT; s._items.forEach(i => i.show()); s.show(); return true; })()" >/dev/null; sleep 0.5
H0=$($T eval "$(rect "$QS")")
$T click $(xy "$SHUT")
sleep 0.8
check "menu de energia abre" "$SHUT.menu.isOpen && $SHUT.menu.actor.visible && $SHUT.menu.actor.height > 40"
check "altura e posição do painel não mudam" "JSON.stringify($(rect "$QS")) === JSON.stringify($H0)"
check "popup acima do rodapé, dentro do painel" "(() => { const a = $SHUT.menu.actor; const [x, y] = a.get_transformed_position(); const [, fy] = $SHUT.get_parent().get_parent().get_transformed_position(); const [px, py, pw] = $H0; return y + a.height <= fy && y >= py && x >= px && x + a.width <= px + pw; })()"
$T shot tests/.run/smoke-3b-energia.png >/dev/null
$T key Escape
sleep 0.5
check "Esc fecha só o menu de energia" "!$SHUT.menu.isOpen && $QS.menu.isOpen"
$T key Escape

echo "[configurações da central]"
$T set hidden-toggles "['dark']"
check "botão oculto sai da grade" "!$(tile DarkModeToggle) && $AC.skins.qs._stashed.length === 1"
$T set hidden-toggles "[]"
check "e volta" "!!$(tile DarkModeToggle)"
$T set qs-columns 2
check "2 colunas" "$QS.menu._grid.layout_manager.nColumns === 2"
$T set qs-columns 3
$T set show-calendar false
check "calendário pode ser ocultado" "!$DM._calendar.get_parent().visible"
$T set show-calendar true

echo "[atalhos]"
$T combo Super_L n
check "Super+N abre a central" "$DM.menu.isOpen"
$T combo Super_L a
check "Super+A troca para as configurações rápidas" "$QS.menu.isOpen && !$DM.menu.isOpen"
check "Super+A não abre a grade de apps" "!Main.overview.visible"
$T key Escape
check "atalhos do GNOME com a mesma tecla saem do caminho" "$AC.shortcuts.removed.includes('toggle-application-view')"

echo "[central: Não perturbe e Limpar tudo]"
$T click $(xy "$DM")
$T click $(xy "$AC.skins.nc._dnd")
check "botão Não perturbe do cabeçalho" "!$NOTIF.get_boolean('show-banners') && $AC.skins.nc._dnd.checked"
$T click $(xy "$AC.skins.nc._dnd")
check "e desliga" "$NOTIF.get_boolean('show-banners')"
$T click $(xy "$AC.skins.nc._clear")
sleep 0.8
check "Limpar tudo esvazia a lista" "$DM._messageList._placeholder.visible && !$AC.skins.nc._clear.visible && Main.messageTray.getSources().every(s => s.notifications.length === 0)"
$T shot tests/.run/smoke-4-vazia.png >/dev/null
$T key Escape
$T notify "Terminal" "Comando concluído" "make terminou em 42 s"
sleep 4

echo "[posições da barra]"
for pos in top left right; do
    $T tbset position $pos; sleep 0.6
    $T click $(xy "$DM")
    check "$pos: central colada na barra" "$DM.menu.isOpen && $(glued "$DM" $pos)"
    $T shot tests/.run/smoke-5-$pos-central.png >/dev/null
    $T key Escape
    $T click $(xy "$QS")
    check "$pos: configurações rápidas coladas na barra" "$QS.menu.isOpen && $(glued "$QS" $pos)"
    $T shot tests/.run/smoke-5-$pos-rapidas.png >/dev/null
    $T key Escape
done
$T tbset position bottom
$T tbset edge-margin 12; $T tbset fit-content true; sleep 0.8
$T click $(xy "$QS")
check "barra flutuante: colada na barra" "$(glued "$QS" bottom)"
$T key Escape
$T eval "(() => { const s = $TB.settings; ['position','edge-margin','fit-content'].forEach(k => s.reset(k)); return true; })()" >/dev/null; sleep 0.6

echo "[temas]"
$T set theme light
$T click $(xy "$QS")
check "tema claro" "$QS.menu.actor.has_style_class_name('ac-light') && $QS.menu.box.style.includes('243, 243, 243')"
$T shot tests/.run/smoke-6-claro-rapidas.png >/dev/null
$T key Escape
$T click $(xy "$DM")
check "tema claro na central" "$DM.menu.actor.has_style_class_name('ac-light') && $DM._messageList.style.includes('243, 243, 243')"
$T shot tests/.run/smoke-6-claro-central.png >/dev/null
$T key Escape
$T set accent blue
check "destaque azul" "$QS.menu.actor.has_style_class_name('ac-accent-blue')"
$T set theme dark
check "tema escuro" "$QS.menu.actor.has_style_class_name('ac-dark') && $QS.menu.box.style.includes('36, 36, 38')"
$T click $(xy "$QS")
$T shot tests/.run/smoke-7-escuro-azul.png >/dev/null
$T key Escape
$T set theme system; $T set accent system

echo "[sem a barra de tarefas]"
$T eval "Main.extensionManager.disableExtension('taskbar@local')" >/dev/null; sleep 0.8
$T combo Super_L n
check "sem barra: central abre no canto superior direito, abaixo da barra do GNOME" "(() => { const [x,y,w] = $(rect "$DM"); const m = $MON; return $DM.menu.isOpen && Math.abs(x + w - (m.x + m.width - $GAP)) <= 2 && y >= Main.panel.height; })()"
$T shot tests/.run/smoke-8-sem-barra.png >/dev/null
$T key Escape
$T eval "Main.extensionManager.enableExtension('taskbar@local')" >/dev/null; sleep 0.8

echo "[desativar / reativar]"
$T eval "Main.extensionManager.disableExtension('action-center@local')" >/dev/null; sleep 0.8
check "menus do GNOME sem as classes da central" "![$QS.menu.actor, $DM.menu.actor].some(a => a.has_style_class_name('ac-panel') || a.style_class.includes('ac-')) && !$QS.menu.box.style_class.includes('ac-box')"
check "grade original: 2 colunas, sistema primeiro, sem blocos" "(() => { const g = $QS.menu._grid; const c = g.get_children(); return g.layout_manager.nColumns === 2 && c[0].has_style_class_name('quick-settings-system-item') && !c.some(i => i.has_style_class_name?.('ac-tile') || i.has_style_class_name?.('ac-footer')) && !c[0].style; })()"
check "botões com o nome ao lado do ícone de novo" "(() => { const t = $QS.menu._grid.get_children().find(c => c.constructor.name === 'DarkModeToggle'); return t._title.get_parent().visible && t.child.orientation === 0 && t.child.get_first_child() === t._icon; })()"
check "central original: lado a lado, botão Limpar do GNOME" "$DM._messageList.get_parent().orientation === 0 && $DM._messageList._clearButton.get_parent().visible && !$DM._messageList.style_class.includes('ac-') && $DM._calendar.get_parent().visible"
check "posição do GNOME (sem _reposition próprio)" "!Object.hasOwn($QS.menu._boxPointer, '_reposition') && !Object.hasOwn($DM.menu._boxPointer, '_reposition')"
check "setas continuam do lado da barra (taskbar)" "$QS.menu._boxPointer._userArrowSide === imports.gi.St.Side.BOTTOM"
check "atalhos do GNOME de volta" "Main.wm._allowedKeybindings['toggle-application-view'] > 0 && Main.wm._allowedKeybindings['focus-active-notification'] > 0 && !Main.wm._allowedKeybindings['notifications-shortcut']"
$T click $(xy "$QS")
check "menu original do GNOME abre" "$QS.menu.isOpen"
$T shot tests/.run/smoke-9-original.png >/dev/null
$T key Escape
$T eval "Main.extensionManager.enableExtension('action-center@local')" >/dev/null; sleep 0.8
check "reativa sem erro" "$QS.menu.actor.has_style_class_name('ac-qs') && $DM.menu.actor.has_style_class_name('ac-nc') && $QS.menu._grid.layout_manager.nColumns === 3"

echo "[erros JS]"
errs=$($T errors)
echo "$errs" | sed 's/^/  /'
[[ $errs == "(sem erros JS)" ]] || fail=1

echo; [[ $fail == 0 ]] && echo "TUDO OK" || echo "HOUVE FALHAS"
exit $fail
