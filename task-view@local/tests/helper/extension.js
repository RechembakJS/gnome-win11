// Usado apenas dentro do GNOME Shell headless de teste (tests/gshell.sh).
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

export default class TestHelper extends Extension {
    enable() {
        global.context.unsafe_mode = true;
        // Fecha a Visão geral só na partida do shell. O GNOME desativa e
        // reativa este helper quando outra extensão é desativada; aí a visão
        // não pode fechar (o smoke testa desativar com ela aberta).
        const hide = () => Main.overview.hide();
        if (Main.layoutManager._startingUp)
            Main.layoutManager.connectObject('startup-complete', hide, this);
        else if (!global._testHelperStarted)
            hide();
        global._testHelperStarted = true;
    }

    disable() {
        Main.layoutManager.disconnectObject(this);
    }
}
