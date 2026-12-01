# Estilo Windows 11 para o GNOME

Um conjunto de extensões para o **GNOME Shell 50+** que deixa a área de trabalho
com a cara e o jeito do Windows 11, e o **Win11 Hub**, um app para instalar,
atualizar, ligar e desligar tudo isso sem mexer em terminal.

| Extensão | O que faz |
|---|---|
| **Menu Iniciar** (`start-menu@local`) | Menu centralizado (ou junto do botão), busca, fixados, recomendados, arquivos recentes, menu de energia e atalhos no clique direito. |
| **Barra de tarefas** (`taskbar@local`) | Barra inferior com apps fixados/abertos, prévias, bandeja, clima, relógio e o botão Iniciar. |
| **Central de ações** (`action-center@local`) | Configurações rápidas e central de notificações. |
| **Visão de tarefas** (`task-view@local`) | Janelas e áreas de trabalho no estilo do Windows 11. |
| **Pesquisa com IA** (`search@local`) | Caixa Pesquisar na barra, pesquisa local e mini chat com IA. |

Cada extensão funciona sozinha, mas elas foram feitas para trabalhar juntas e
seguem o mesmo visual (tema claro/escuro/sistema e cor de destaque).

## Instalar (recomendado)

Num terminal, rode:

```bash
curl -fsSL https://raw.githubusercontent.com/RechembakJS/gnome-win11/main/install.sh | bash
```

Isso instala o **Win11 Hub** na sua pasta de usuário (sem `sudo`) e abre o app.
No Hub, clique em **Instalar e ativar tudo** ou escolha extensão por extensão.
Depois **saia e entre na sessão** (no Wayland o GNOME só carrega extensões novas
no login).

Para instalar e ativar tudo direto, sem abrir o app:

```bash
curl -fsSL https://raw.githubusercontent.com/RechembakJS/gnome-win11/main/install.sh | bash -s -- --all
```

### O que o Hub faz

- Instala, atualiza e remove cada extensão.
- Liga e desliga na hora (extensões já carregadas pelo GNOME).
- Abre as configurações de cada extensão.
- Avisa e desliga extensões que fazem a mesma coisa (Dash to Panel, Ubuntu Dock,
  Dash to Dock, ArcMenu), sempre pedindo confirmação.
- Procura atualizações neste repositório (botão no canto superior esquerdo).

### Onde fica cada coisa

| Caminho | Conteúdo |
|---|---|
| `~/.local/share/win11-hub/` | código do Hub e das extensões |
| `~/.local/bin/win11-hub` | comando para abrir o Hub |
| `~/.local/share/gnome-shell/extensions/` | extensões instaladas |
| `~/.config/start-menu/` | fixados e dados do Menu Iniciar |

Para remover tudo: use **Remover** em cada extensão no Hub e depois apague
`~/.local/share/win11-hub`, `~/.local/bin/win11-hub` e
`~/.local/share/applications/io.github.win11hub.Hub.desktop`.

## Requisitos

- GNOME Shell 50 ou mais novo (testado no Ubuntu com GNOME 50.1, Wayland).
- `gjs`, libadwaita e `glib-compile-schemas` (já vêm no Ubuntu com GNOME).

## Instalação manual (sem o Hub)

Em [Releases](../../releases) há um `.zip` por extensão:

```bash
gnome-extensions install --force start-menu@local.shell-extension.zip
```

Depois saia e entre na sessão e ligue a extensão no app **Extensões**.

## Desenvolvimento

Cada extensão tem um ambiente de teste que roda um GNOME Shell **headless e
isolado**, sem precisar sair da sessão:

```bash
start-menu@local/tests/smoke.sh     # testes automáticos + capturas em tests/.run/
hub/tests/gshell.sh start           # GNOME de teste para o Hub
hub/tests/gshell.sh install --all   # roda o install.sh com o pacote local
```

- `tools/pack.sh` gera `dist/` com um `.zip` por extensão e o pacote completo.
- `tools/set-repo.sh DONO/NOME` grava o repositório no instalador, no Hub e neste README.
- Rodar o Hub direto do clone (`gjs -m hub/win11-hub.js`) entra em modo
  desenvolvimento: as extensões vêm desta pasta e as atualizações são pelo git.
- Para desenvolver com links em vez de cópias, crie links em
  `~/.local/share/gnome-shell/extensions/` apontando para as pastas deste
  repositório; o Hub reconhece e não sobrescreve.

## Licença

GPL-3.0-or-later, como a maioria das extensões do GNOME.
