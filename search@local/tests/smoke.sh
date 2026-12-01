#!/usr/bin/env bash
# Teste automático da pesquisa com IA no GNOME Shell headless. Uso: tests/smoke.sh
# (MODE=ubuntu tests/smoke.sh usa o modo de sessão do Ubuntu, com o tema Yaru.)
# Reinicia o shell de teste, sobe o servidor FALSO de IA (nenhuma chave real,
# nada sai do computador), executa o roteiro e salva capturas em tests/.run/.
set -uo pipefail
cd "$(dirname "$0")/.."
T=tests/gshell.sh
RUN=tests/.run
X='Main.extensionManager.lookup("search@local").stateObj'
P="$X.panel"
TB='Main.extensionManager.lookup("taskbar@local").stateObj.taskbar'
BAR="$TB.bars[0]"
BTN="[...$X.buttons].find(b => b.bar === $BAR).actor"
FAKE='http://127.0.0.1:18765/v1'
KEY_OK='sk-test-ok-123456'
fail=0
check() { # descrição, expressão JS que deve dar true
    local r; r=$($T eval "$2" 2>&1)
    if [[ $r == true ]]; then echo "  ok    $1"; else echo "  FALHA $1  ($r)"; fail=1; fi
}
xy() { $T eval "(() => { const a = $1; const [x,y] = a.get_transformed_position(); const [w,h] = a.get_transformed_size(); return Math.round(x+w/2)+' '+Math.round(y+h/2); })()" | tr -d '"'; }
# espera até a expressão dar true (máx. N décimos de segundo)
wait_for() { for _ in $(seq 1 "${2:-60}"); do [[ $($T eval "$1" 2>/dev/null) == true ]] && return 0; sleep 0.1; done; return 1; }
store_key() { # id, chave (só no chaveiro isolado do shell de teste)
    $T eval "(() => { const S = imports.gi.Secret; const sc = new S.Schema('org.gnome.shell.extensions.search.ApiKey', S.SchemaFlags.NONE, {provider: S.SchemaAttributeType.STRING}); return S.password_store_sync(sc, {provider: '$1'}, S.COLLECTION_DEFAULT, 'teste', '$2', null); })()" >/dev/null
}
posts() { grep -c '"method": "POST"' $RUN/fakeai.log; }
chat_send() { $T eval "$P._chatEntry.text = '$1'; $P._sendFromChat(); true" >/dev/null; }
idle() { wait_for "!$P.running" "${1:-80}"; }
last_ai_text() { echo "($P.messages.filter(m => m.role === 'assistant').pop()?.text ?? '')"; }
cards() { echo "$P._chatList.get_children().filter(c => c.has_style_class_name?.('$1'))"; }

$T start >/dev/null || exit 1
$T fakeai start >/dev/null || exit 1
# arquivo de exemplo numa pasta visível (o Arquivos ignora pastas ocultas como .run)
SAMPLE=tests/amostra
mkdir -p $SAMPLE; echo 'conteúdo de teste da pesquisa' > $SAMPLE/srtestearquivo.txt
trap 'rm -rf "$SAMPLE"' EXIT
store_key pfake "$KEY_OK"; store_key pfo "$KEY_OK"; store_key pbad 'sk-wrong-9999999999'
$T set providers "[
 {\"id\":\"pfake\",\"name\":\"Anthropic (teste)\",\"kind\":\"anthropic\",\"baseUrl\":\"$FAKE\",\"models\":\"fake-claude, nao-existe\"},
 {\"id\":\"pfo\",\"name\":\"OpenAI (teste)\",\"kind\":\"openai\",\"baseUrl\":\"$FAKE\",\"models\":\"fake-gpt\"},
 {\"id\":\"pbad\",\"name\":\"Chave errada\",\"kind\":\"openai\",\"baseUrl\":\"$FAKE\",\"models\":\"fake-gpt\"},
 {\"id\":\"poff\",\"name\":\"Fora do ar\",\"kind\":\"compat\",\"baseUrl\":\"http://127.0.0.1:18799/v1\",\"models\":\"x\"},
 {\"id\":\"pnokey\",\"name\":\"Sem chave\",\"kind\":\"anthropic\",\"baseUrl\":\"$FAKE\",\"models\":\"fake-claude\"}]"
$T set search-provider pfake; $T set chat-provider pfake

echo "[barra]"
check "caixa Pesquisar entre o Iniciar e a Visão de tarefas" "(() => { const s = $BAR.startSlot.get_transformed_position()[0]; const q = $BTN.get_transformed_position()[0]; const t = $BAR.taskViewSlot.get_transformed_position()[0]; return s < q && q < t && $BTN.mapped && $BTN.has_style_class_name('sr-bar-box'); })()"
check "caixa com o texto Pesquisar e a lupa" "$BTN.child.get_children()[1]?.text === 'Pesquisar' && $BTN.width >= 190"
$T shot $RUN/smoke-1-barra.png >/dev/null
$T set bar-style icon
check "só ícone" "$BTN.has_style_class_name('sr-bar-icon-only') && $BTN.child.get_n_children() === 1"
$T set bar-style hidden
check "oculto: slot vazio e escondido" "$BAR.searchSlot.get_n_children() === 0 && !$BAR.searchSlot.visible"
$T set bar-style box

for side in left top right; do
    $T tbset position $side; sleep 0.8
    $T click $(xy "$BTN")
    case $side in
        left) cond="$P._box.get_transformed_position()[0] >= $BAR.width" ;;
        right) cond="$P._box.get_transformed_position()[0] + $P._box.width <= $BAR.get_transformed_position()[0]" ;;
        top) cond="$P._box.get_transformed_position()[1] >= $BAR.height" ;;
    esac
    check "barra $side: ícone na barra e painel do lado de dentro" "$P.isOpen && $cond && ('$side' === 'top' || $BTN.has_style_class_name('sr-bar-icon-only'))"
    [[ $side == left ]] && $T shot $RUN/smoke-2-esquerda.png >/dev/null
    $T key Escape
done
$T tbset position bottom; sleep 0.8

echo "[pesquisa local, sem rede]"
$T click $(xy "$BTN")
check "clique abre o painel acima da barra" "$P.isOpen && $P.tab === 'search' && $P._box.get_transformed_position()[1] + $P._box.height <= $BAR.get_transformed_position()[1]"
check "campo de pesquisa com foco" "global.stage.key_focus === $P._entry.clutter_text"
$T type 'x'; $T eval "$P._entry.text = ''; true" >/dev/null   # 1º caractere se perde no headless
$T type 'calc'; sleep 0.3
check "acha o app (Melhor correspondência)" "$P._rows.some(r => r._item.app?.get_id() === 'org.gnome.Calculator.desktop')"
check "linha Perguntar à IA mostra para onde vai" "(() => { const r = $P._rows.find(r => r._isAi); return !!r && r._item.description.includes('Anthropic (teste)'); })()"
check "Enter vai para o resultado local, não para a IA" "!$P._rows[$P._selected]._isAi"
$T eval "$P._entry.text = '12*7+1'; true" >/dev/null
wait_for "$P._rows.some(r => r._item.kind === 'calculator')" 60
check "calculadora do GNOME" "$P._rows.some(r => r._item.kind === 'calculator' && (r._item.name + r._item.description).includes('85'))"
$T eval "$P._entry.text = 'srtestearquivo'; true" >/dev/null
wait_for "$P._rows.some(r => r._item.kind === 'files')" 150
check "acha arquivos (provedor Arquivos)" "$P._rows.some(r => r._item.kind === 'files' && r._item.name.includes('srtestearquivo'))"
$T shot $RUN/smoke-3-arquivos.png >/dev/null
$T eval "$P._entry.text = 'zzqqxxnada'; true" >/dev/null; sleep 3
check "sem resultados: a seleção vai para a IA só no fim" "$P._rows.length === 1 && $P._rows[$P._selected]?._isAi === true"
check "nada foi à rede na pesquisa local" "$X.ai.requestCount === 0"
[[ $(posts) == 0 ]] && echo "  ok    servidor falso não recebeu nada" || { echo "  FALHA servidor falso recebeu pedidos"; fail=1; }
$T eval "$P._entry.text = 'calc'; true" >/dev/null; sleep 0.3
$T key Return; sleep 1.5
check "Enter abre o app e fecha o painel" "!$P.isOpen && global.display.list_all_windows().some(w => w.get_wm_class()?.toLowerCase().includes('calculator'))"
$T eval "global.display.list_all_windows().forEach(w => w.get_wm_class()?.toLowerCase().includes('calculator') && w.delete(0)); true" >/dev/null; sleep 0.8

echo "[IA: pergunta em streaming]"
$T click $(xy "$BTN")
$T type 'x'; $T eval "$P._entry.text = ''; true" >/dev/null
$T type 'oi'
$T key Tab
check "Tab leva a pergunta ao chat" "$P.tab === 'chat' && $P.messages[0]?.text === 'oi'"
wait_for "$P._chatList.get_children().some(c => c.has_style_class_name?.('sr-msg-ai'))" 30
sleep 0.7
check "resposta chega aos pedaços (streaming)" "(() => { const t = $P._chatList.get_children().filter(c => c.has_style_class_name?.('sr-msg-ai')).pop(); return $P.running && t.get_children().some(c => c.has_style_class_name?.('sr-msg-status')); })()"
$T shot $RUN/smoke-4-streaming.png >/dev/null
idle
check "resposta completa com Markdown (negrito, lista, código)" "$(last_ai_text).includes('Fim da resposta') && $P._chatList.get_children().some(c => c.get_children?.().some(b => b.has_style_class_name?.('sr-msg-body') && b.get_children().some(x => x.has_style_class_name?.('sr-code'))))"
grep -q '"path": "/v1/messages".*"version": "2026-10-21"' $RUN/fakeai.log && echo "  ok    cabeçalho anthropic-version" || { echo "  FALHA cabeçalho anthropic-version"; fail=1; }
$T shot $RUN/smoke-5-resposta.png >/dev/null

echo "[raciocínio recolhido]"
AIV="$P._chatList.get_children().filter(c => c.has_style_class_name?.('sr-msg-ai')).pop()"
THINK="$AIV.get_children().find(c => c.has_style_class_name?.('sr-think'))"
check "raciocínio aparece recolhido, com o tempo" "!!$THINK && !$THINK.get_children()[1].visible && $THINK.get_children()[0].child.get_children()[1].text.startsWith('Raciocínio')"
$T click $(xy "$THINK.get_children()[0]")
check "um clique mostra o raciocínio" "$THINK.get_children()[1].visible && $THINK.get_children()[1].text.includes('pensar')"
$T shot $RUN/smoke-5b-raciocinio.png >/dev/null
$T click $(xy "$THINK.get_children()[0]")
check "outro clique recolhe" "!$THINK.get_children()[1].visible"

echo "[IA: ferramentas]"
calc_wins="global.display.list_all_windows().filter(w => w.get_wm_class()?.toLowerCase().includes('calculator')).length"
$T type 'x'; $T eval "$P._chatEntry.text = ''; true" >/dev/null
chat_send 'abrir calculator'
wait_for "$P._pendingAsks.size === 1" 60
check "a IA usou search_computer e o painel mostra o que foi enviado" "$(cards sr-tool).some(c => c.get_children().some(l => (l.text ?? '').includes('Resultado enviado para Anthropic (teste)')))"
check "abrir pede confirmação (dentro do cartão da ferramenta) e nada abriu ainda" "$P.lastAsk.get_parent().has_style_class_name('sr-tool') && $calc_wins === 0"
$T shot $RUN/smoke-6-confirmar.png >/dev/null
$T click $(xy "$P.lastAsk._ok")
idle
check "depois do sim, abriu e a IA respondeu" "$calc_wins === 1 && $(last_ai_text).includes('abri')"
grep -q 'SIG123' $RUN/fakeai.log && echo "  ok    bloco thinking com assinatura voltou ao provedor" || { echo "  FALHA thinking não voltou"; fail=1; }
chat_send 'procurar srtestearquivo'; idle
check "procurar arquivos: nomes enviados (política: enviar)" "$(last_ai_text).includes('srtestearquivo')"
$T set ai-file-names never
chat_send 'procurar srtestearquivo'; idle
check "política 'nunca': nomes de arquivos não vão para a IA" "!$(last_ai_text).includes('srtestearquivo')"
$T set ai-file-names allow
chat_send "leia ~/${PWD#$HOME/}/$SAMPLE/srtestearquivo.txt"
wait_for "$P._pendingAsks.size === 1" 60
check "ler conteúdo pede permissão" "$P.lastAsk.has_style_class_name('sr-confirm-content')"
$T click $(xy "$P.lastAsk._no"); idle
check "negado: conteúdo não foi enviado" "$(last_ai_text).includes('não permitiu')"
grep -q 'conteúdo de teste da pesquisa' $RUN/fakeai.log && { echo "  FALHA conteúdo vazou"; fail=1; } || echo "  ok    conteúdo do arquivo não apareceu no servidor"
python3 -c "
import json,sys
last=[json.loads(l) for l in open('$RUN/fakeai.log') if '\"POST\"' in l][-1]
sys.exit(0 if len(last['body']['messages']) >= 10 and last['body']['messages'][0]['content']=='oi' else 1)" \
    && echo "  ok    pedido mais recente leva as mensagens anteriores" || { echo "  FALHA histórico"; fail=1; }

echo "[programas: procurar e instalar]"
chat_send 'instalar gimp'
wait_for "$P._pendingAsks.size === 1" 80
check "procurou nas fontes (Flathub, Snap, APT) e mostrou o que achou" "$(cards sr-tool).some(c => c.get_children().some(l => (l.text ?? '').includes('GIMP · Flatpak (Flathub)') && l.text.includes('Snap') && l.text.includes('já instalado')))"
check "instalar pede confirmação com o comando" "$P.lastAsk.has_style_class_name('sr-confirm-install') && $P.lastAsk.get_children().some(l => (l.text ?? '').includes('flatpak install -y --noninteractive flathub org.gimp.GIMP'))"
grep -q "flatpak install" $RUN/fakepkg.log && { echo "  FALHA instalou sem confirmação"; fail=1; } || echo "  ok    nada instalado antes do sim"
$T shot $RUN/smoke-6b-instalar.png >/dev/null
$T click $(xy "$P.lastAsk._ok")
wait_for "$(cards sr-tool).some(c => c.get_children().some(l => l.has_style_class_name?.('sr-card-progress')))" 40
check "progresso da instalação no cartão" "$(cards sr-tool).some(c => c.get_children().some(l => l.has_style_class_name?.('sr-card-progress') && l.text.includes('%')))"
idle 120
check "instalou (comando falso) e a IA concluiu" "$(last_ai_text).includes('instalado')"
grep -q "flatpak install -y --noninteractive flathub org.gimp.GIMP" $RUN/fakepkg.log && echo "  ok    comando fixo com o ID validado" || { echo "  FALHA comando de instalação"; fail=1; }
$T set ai-install false
chat_send 'oi'; idle
python3 -c "
import json,sys
last=[json.loads(l) for l in open('$RUN/fakeai.log') if '\"POST\"' in l][-1]
names=[t['name'] for t in last['body'].get('tools',[])]
sys.exit(0 if 'install_software' not in names and 'search_computer' in names else 1)" \
    && echo "  ok    opção desligada: a IA não recebe as ferramentas de instalar" || { echo "  FALHA ferramentas de instalar"; fail=1; }
$T set ai-install true

echo "[mini chat: modelo, histórico, nova conversa]"
n=$($T eval "$P._chatList.get_n_children()")
$T key Escape
check "Esc fecha o painel" "!$P.isOpen"
$T eval "$P.open({tab: 'chat', anchor: $BTN, bar: $BAR}); true" >/dev/null; sleep 0.4
check "reabrir o chat mantém o histórico" "$P._chatList.get_n_children() === $n && $P.messages.length >= 10"
$T click $(xy "$P._modelBtn"); sleep 1.2   # o menu se refaz quando a lista da chave chega
MENU_ITEMS="$P._menu.get_children()[1].child.get_children()"
check "menu de modelos lista os provedores" "!!$P._menu && $MENU_ITEMS.some(c => (c.text ?? '').startsWith('OpenAI (teste)'))"
$T shot $RUN/smoke-7-modelos.png >/dev/null
$T click $(xy "$MENU_ITEMS.find(c => c.child?.get_children?.().some(l => l.text === 'fake-gpt'))")
check "troca para OpenAI (teste) · fake-gpt" "$P._sel.providerId === 'pfo' && $P._modelBtn.child.get_children()[0].text.includes('fake-gpt')"
chat_send 'abrir calculator'
wait_for "$P._pendingAsks.size === 1" 60
$T click $(xy "$P.lastAsk._no"); idle
check "formato OpenAI: ferramenta e recusa ('Agora não')" "$(last_ai_text).includes('não abri') && $calc_wins === 1"
grep -q '"path": "/v1/chat/completions"' $RUN/fakeai.log && echo "  ok    pedido em /chat/completions" || { echo "  FALHA chat/completions"; fail=1; }
$T click $(xy "$P._newBtn")
check "Nova conversa limpa o histórico" "$P.messages.length === 0 && !!$P._chatEmpty"
$T shot $RUN/smoke-8-vazio.png >/dev/null

echo "[modelos preferidos e modelo padrão]"
menu_has() { echo "$P._menu.get_children()[1].child.get_children().some(c => c.child?.get_children?.().some(l => l.text === '$1'))"; }
$T eval "(() => { const s = $X.settings; const l = JSON.parse(s.get_string('providers')); l[0].models = 'fake-claude'; l[0].fetched = ['fake-claude', 'fake-mini']; s.set_string('providers', JSON.stringify(l)); return true; })()" >/dev/null
$T click $(xy "$P._newBtn")
$T click $(xy "$P._modelBtn"); sleep 1
check "menu mostra só os preferidos" "$(menu_has fake-claude) && !$(menu_has fake-mini)"
$T eval "$P._menuSearch.text = 'mini'; true" >/dev/null; sleep 0.3
check "a busca do menu acha os outros modelos da chave" "$(menu_has fake-mini) && !$(menu_has fake-claude)"
$T shot $RUN/smoke-7b-busca-modelo.png >/dev/null
$T key Return; sleep 0.3
check "Enter escolhe o modelo achado" "!$P._menu && $P._sel.model === 'fake-mini'"
$T click $(xy "$P._modelBtn"); sleep 0.5
$T click $(xy "$P._defaultBtn"); sleep 0.3
check "Usar como padrão grava provedor e modelo" "$X.settings.get_string('chat-provider') === 'pfake' && $X.settings.get_string('chat-model') === 'fake-mini'"
$T key Escape; $T eval "$P.open({tab: 'chat', anchor: $BTN, bar: $BAR}); true" >/dev/null
$T click $(xy "$P._newBtn")
check "novo chat começa no modelo padrão" "$P._current().model === 'fake-mini' && $P._modelBtn.child.get_children()[0].text.includes('fake-mini')"
$T set chat-model "''"
$T eval "(() => { const s = $X.settings; const l = JSON.parse(s.get_string('providers')); l[0].models = 'fake-claude, nao-existe'; s.set_string('providers', JSON.stringify(l)); return true; })()" >/dev/null

echo "[erros amigáveis]"
sel() { $T eval "$P._sel = {providerId: '$1', model: '$2'}; $P._syncChatHeader(); true" >/dev/null; }
errtxt="($P._chatList.get_children().filter(c => c.has_style_class_name?.('sr-error')).pop()?.get_children()[0].get_children()[1].text ?? '')"
sel pbad fake-gpt; chat_send 'oi'; idle
check "chave inválida → mensagem amigável" "$errtxt.includes('Chave inválida')"
check "a chave não aparece na tela" "!JSON.stringify($P._chatList.get_children().map(c => c.get_children?.().map(d => d.text))).includes('sk-wrong')"
$T shot $RUN/smoke-9-erro.png >/dev/null
$T click $(xy "$P._newBtn"); sel poff x; chat_send 'oi'; idle
check "erro de rede → mensagem amigável" "$errtxt.includes('Sem conexão com 127.0.0.1')"
$T click $(xy "$P._newBtn"); sel pfake nao-existe; chat_send 'oi'; idle
check "modelo inexistente → mensagem amigável" "$errtxt.includes('não encontrou o modelo')"
$T click $(xy "$P._newBtn"); sel pnokey fake-claude; chat_send 'oi'; idle
check "sem chave cadastrada → aviso com atalho para as configurações" "$errtxt.includes('Não há chave de API')"
$T set ai-timeout 10
$T click $(xy "$P._newBtn"); sel pfake fake-claude; chat_send 'lento'
check "o shell continua respondendo durante a espera" "1 + 1 === 2"
sleep 2; check "botão vira Parar enquanto espera" "$P.running && $P._sendBtn.has_style_class_name('sr-stop')"
idle 160
check "tempo limite → mensagem amigável" "$errtxt.includes('demorou demais')"
$T set ai-timeout 120
$T click $(xy "$P._newBtn"); chat_send 'lento'; sleep 1
$T click $(xy "$P._sendBtn"); idle 30
check "Parar interrompe" "$P._chatList.get_children().some(c => c.text === 'Interrompido.')"
if grep -q "$KEY_OK\|sk-wrong" $RUN/shell.log; then echo "  FALHA chave apareceu no log"; fail=1; else echo "  ok    nenhuma chave no log do shell"; fi

echo "[temas]"
$T click $(xy "$P._newBtn")
$T set theme light; sleep 0.3
check "tema claro" "$P.has_style_class_name('sr-light')"
chat_send 'oi'; idle
$T shot $RUN/smoke-10-claro.png >/dev/null
$T set theme dark; sleep 0.3
check "tema escuro" "$P.has_style_class_name('sr-dark')"
$T shot $RUN/smoke-11-escuro.png >/dev/null
$T set accent blue; sleep 0.2
check "destaque azul" "$P.has_style_class_name('sr-accent-blue')"
$T set theme taskbar; $T set accent taskbar; $T tbset theme dark; sleep 0.4
check "tema igual ao da barra (escuro)" "$P.has_style_class_name('sr-dark')"
$T tbset theme light; sleep 0.4
check "tema igual ao da barra (claro)" "$P.has_style_class_name('sr-light')"
$T tbset theme system; sleep 0.2
$T key Escape

echo "[atalho e auto-ocultar]"
$T set search-shortcut "['<Super>y']"; sleep 0.3
check "atalho configurável registrado" "$X._keys.includes('search-shortcut')"
$T set search-shortcut "[]"; sleep 0.3
check "sem atalho por padrão" "!$X._keys.includes('search-shortcut')"
$T tbset auto-hide true; sleep 0.3
$T eval "$P.open({tab: 'search', anchor: $BTN, bar: $BAR}); true" >/dev/null; $T move 960 300; sleep 1.5
check "com o painel aberto a barra não se esconde" "!$BAR.isHidden"
$T key Escape; $T tbset auto-hide false; sleep 0.5

echo "[configurações]"
$T prefs; sleep 2
$T shot $RUN/smoke-12-prefs.png >/dev/null
check "janela de configurações abre" "global.display.list_all_windows().some(w => (w.get_title() ?? '').includes('Pesquisa com IA'))"
$T eval "global.display.list_all_windows().forEach(w => (w.get_title() ?? '').includes('Pesquisa com IA') && w.delete(0)); true" >/dev/null; sleep 0.5

echo "[desativar / reativar]"
$T eval "Main.extensionManager.disableExtension('search@local')" >/dev/null; sleep 0.8
check "desativar restaura a barra (slot vazio)" "$BAR.searchSlot.get_n_children() === 0 && !$BAR.searchSlot.visible && !Main.layoutManager.uiGroup.get_children().some(c => c.has_style_class_name?.('sr-layer'))"
$T eval "Main.extensionManager.enableExtension('search@local')" >/dev/null; sleep 0.8
check "reativa sem erro" "$BAR.searchSlot.get_n_children() === 1"
$T eval "Main.extensionManager.disableExtension('taskbar@local')" >/dev/null; sleep 0.8
check "sem a barra de tarefas: botão na barra do GNOME" "!!Main.panel.statusArea['search@local']"
$T eval "Main.extensionManager.enableExtension('taskbar@local')" >/dev/null; sleep 1.2
check "barra de volta: caixa de volta nela" "!Main.panel.statusArea['search@local'] && $BAR.searchSlot.get_n_children() === 1"

echo "[erros JS]"
errs=$($T errors | grep -vE 'transient scope|Activating service')
[[ -z $errs ]] && errs="(sem erros JS)"
echo "$errs" | sed 's/^/  /'
[[ $errs == "(sem erros JS)" ]] || fail=1
$T fakeai stop >/dev/null

echo; [[ $fail == 0 ]] && echo "TUDO OK" || echo "HOUVE FALHAS"
exit $fail
