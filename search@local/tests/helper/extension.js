// Usado apenas dentro do GNOME Shell headless de teste (tests/gshell.sh).
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

export default class TestHelper extends Extension {
    enable() {
        global.context.unsafe_mode = true;
        const hide = () => Main.overview.hide();
        if (Main.layoutManager._startingUp)
            Main.layoutManager.connectObject('startup-complete', hide, this);
        else
            hide();
    }

    disable() {
        Main.layoutManager.disconnectObject(this);
    }
}
