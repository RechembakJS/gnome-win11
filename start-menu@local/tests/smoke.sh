#!/usr/bin/env bash
# Teste automático do menu no GNOME Shell headless. Uso: tests/smoke.sh
# Reinicia o shell de teste (carrega o código atual), executa o roteiro,
# verifica o estado interno e salva capturas em tests/.run/.
set -uo pipefail
cd "$(dirname "$0")/.."
T=tests/gshell.sh
M='Main.extensionManager.lookup("start-menu@local").stateObj._menu'
fail=0
check() { # descrição, expressão JS que deve dar true
    local r; r=$($T eval "$2" 2>&1)
    if [[ $r == true ]]; then echo "  ok    $1"; else echo "  FALHA $1  ($r)"; fail=1; fi
}
at() { $T find "$1" | tr -d '"'; }  # coordenadas do texto

$T start >/dev/null || exit 1

echo "[abrir]"
$T open
check "menu abre" "$M.isOpen"
check "posição segue o botão (centro ou junto dele)" "(() => { const [x] = $M._menu.get_transformed_position(); const [w] = $M._menu.get_transformed_size(); const mon = Main.layoutManager.primaryMonitor; const b = Main.extensionManager.lookup('start-menu@local').stateObj._button; const [bx] = b.get_transformed_position(); const [bw] = b.get_transformed_size(); const centered = Math.abs(x + w/2 - (mon.x + mon.width/2)) <= 1; const nearBtn = Math.abs(bx + bw/2 - (mon.x + mon.width/2)) > w/2; return nearBtn ? (x <= Math.max(bx, mon.x + 24) && x >= mon.x) : centered; })()"
check "logo acima da barra" "(() => { const [, y] = $M._menu.get_transformed_position(); const [, h] = $M._menu.get_transformed_size(); const wa = Main.layoutManager.getWorkAreaForMonitor(0); const gap = wa.y + wa.height - (y + h); return gap > 0 && gap <= 24; })()"
$T shot tests/.run/smoke-1-menu.png >/dev/null

echo "[todos os apps]"
$T click $(at Todos)
check "página Todos" "$M._currentPage === $M._allPage"
check "itens de Todos alinhados à esquerda" "$M._allList.get_children().filter(c => c instanceof imports.gi.St.Button).every(b => { const [bx] = b.get_transformed_position(); const [cx] = b.child.get_transformed_position(); return cx - bx <= 16; })"
$T shot tests/.run/smoke-2-todos.png >/dev/null
$T key Escape
check "Esc volta à página inicial" "$M._currentPage === $M._mainPage"

echo "[busca]"
$T type calc
check "busca mostra resultados" "$M._currentPage === $M._searchPage && $M._searchResults.length > 0"
$T shot tests/.run/smoke-3-busca.png >/dev/null
$T key Escape

echo "[energia]"
$T eval "$M._closePopup()" >/dev/null
$T eval "(() => { const b = $M._menu.get_last_child().get_last_child(); const [x,y] = b.get_transformed_position(); const [w,h] = b.get_transformed_size(); return Math.round(x+w/2)+' '+Math.round(y+h/2); })()" | tr -d '"' > tests/.run/power.xy
$T click $(cat tests/.run/power.xy)
check "menu de energia abre" "$M._popup !== null"
$T shot tests/.run/smoke-4-energia.png >/dev/null

echo "[clique direito em app fixado]"
$T key Escape
$T click $(at Firefox) 3
check "menu de contexto abre" "$M._popup !== null"
check "itens do menu de contexto alinhados à esquerda" "$M._popup.get_children().every(b => { const [bx] = b.get_transformed_position(); const [cx] = b.child.get_transformed_position(); return cx - bx <= 16; })"
$T shot tests/.run/smoke-5-contexto.png >/dev/null
$T key Escape

echo "[fechar]"
$T click 100 100
check "clique fora fecha" "!$M.isOpen"

echo "[clique direito no botão Iniciar]"
BTN=$($T eval "(() => { const b = Main.extensionManager.lookup('start-menu@local').stateObj._button; const [x,y]=b.get_transformed_position(); const [w,h]=b.get_transformed_size(); return Math.round(x+w/2)+' '+Math.round(y+h/2); })()" | tr -d '"')
$T click $BTN 3
check "menu de atalhos abre" "$M._popup !== null && !!$M._buttonMenuGrab && !$M.isOpen"
$T shot tests/.run/smoke-6-botao-direito.png >/dev/null
$T key Escape
check "Esc fecha o menu de atalhos" "!$M._buttonMenuGrab && !$M._overlay.visible"

echo "[configurações]"
$T set theme light; $T open
check "tema claro aplicado" "$M._overlay.has_style_class_name('sm-light')"
$T close; $T set theme dark; $T open
check "tema escuro aplicado" "$M._overlay.has_style_class_name('sm-dark')"
$T close; $T set pinned-columns 4; $T open
check "4 colunas deixam o menu mais estreito" "$M._menu.get_transformed_size()[0] < 600"
$T close; $T set show-recommended false; $T open
check "Recomendado pode ser ocultado" "!$M._recSection.get_parent()"
$T close; $T set icon dots
check "ícone do botão troca" "Main.extensionManager.lookup('start-menu@local').stateObj._button._icon.gicon.get_file().get_basename() === 'dots-symbolic.svg'"
$T set show-button false
check "botão pode ser ocultado" "!Main.extensionManager.lookup('start-menu@local').stateObj._button"

echo "[erros JS]"
errs=$($T errors)
echo "$errs" | sed 's/^/  /'
[[ $errs == "(sem erros JS)" ]] || fail=1

echo; [[ $fail == 0 ]] && echo "TUDO OK" || echo "HOUVE FALHAS"
exit $fail
