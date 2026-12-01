// Clima para a barra de tarefas: GWeather (a mesma biblioteca do relógio do
// GNOME, dados do met.no) com local automático (Geoclue) ou cidade escolhida
// nas configurações. Os textos das condições são traduzidos aqui, porque o
// GWeather segue o idioma do sistema.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GWeather from 'gi://GWeather?version=4.0';
import Geoclue from 'gi://Geoclue?version=2.0';

Gio._promisify(Geoclue.Simple, 'new');   // o shell já faz o mesmo em misc/weather.js

const UPDATE_SECONDS = 30 * 60;

// Nome do ícone simbólico do GWeather → descrição em português
const SUMMARY = [
    ['storm', 'Tempestade'],
    ['showers-scattered', 'Pancadas de chuva'],
    ['showers', 'Chuva'],
    ['snow', 'Neve'],
    ['fog', 'Neblina'],
    ['windy', 'Ventania'],
    ['tornado', 'Tornado'],
    ['severe-alert', 'Alerta de tempo'],
    ['overcast', 'Nublado'],
    ['few-clouds', 'Parcialmente nublado'],
    ['clear', 'Céu limpo'],
];

export function summaryFor(iconName) {
    for (const [key, text] of SUMMARY) {
        if (iconName?.includes(key))
            return text;
    }
    return 'Tempo';
}

export class WeatherService {
    constructor(settings) {
        this._settings = settings;
        this._listeners = new Set();
        this._world = GWeather.Location.get_world();
        this._info = new GWeather.Info({
            application_id: 'org.gnome.Shell',
            contact_info: 'https://gitlab.gnome.org/GNOME/gnome-shell/-/raw/HEAD/gnome-shell.doap',
            enabled_providers: GWeather.Provider.METAR | GWeather.Provider.MET_NO,
        });
        this._info.connectObject('updated', () => this._notify(), this);
        this._timer = 0;
        this._gclue = null;
        this._cancel = null;
        this.status = 'idle';       // idle | locating | loading | ready | no-location | error

        this._settings.connectObject('changed', (_s, key) => {
            if (['show-weather', 'weather-auto', 'weather-city', 'weather-latitude', 'weather-longitude'].includes(key))
                this._configure();
            else if (key === 'weather-units')
                this._notify();
        }, this);
        this._configure();
    }

    // ---- estado ------------------------------------------------------------

    get unitSymbol() {
        return this._settings.get_string('weather-units') === 'f' ? '°F' : '°C';
    }

    _unit() {
        return this._settings.get_string('weather-units') === 'f'
            ? GWeather.TemperatureUnit.FAHRENHEIT : GWeather.TemperatureUnit.CENTIGRADE;
    }

    _temp(info) {
        const [ok, t] = info.get_value_temp(this._unit());
        return ok ? `${Math.round(t)}°` : '--';
    }

    // Dados atuais para a interface
    get current() {
        const info = this._info;
        if (this.status !== 'ready' || !info.is_valid())
            return null;
        const icon = info.get_symbolic_icon_name();
        return {
            temp: this._temp(info),
            icon,
            summary: summaryFor(icon),
            city: this._cityName ?? info.get_location_name() ?? '',
        };
    }

    // Próximas horas (uma a cada `step` horas)
    forecast(count = 5, step = 3) {
        const now = GLib.get_real_time() / 1e6;
        const out = [];
        let next = now;
        for (const f of this._info.get_forecast_list()) {
            const [ok, ts] = f.get_value_update();
            if (!ok || ts < next)
                continue;
            out.push({
                time: GLib.DateTime.new_from_unix_local(ts).format('%Hh'),
                temp: this._temp(f),
                icon: f.get_symbolic_icon_name(),
            });
            next = ts + step * 3600 - 60;
            if (out.length >= count)
                break;
        }
        return out;
    }

    subscribe(fn) {
        this._listeners.add(fn);
        return () => this._listeners.delete(fn);
    }

    _notify() {
        if (this.status === 'loading' || this.status === 'ready')
            this.status = this._info.is_valid() ? 'ready' : 'error';
        for (const fn of this._listeners)
            fn();
    }

    _setStatus(status) {
        this.status = status;
        this._notify();
    }

    // ---- local -------------------------------------------------------------

    _configure() {
        this._cancel?.cancel();
        this._cancel = null;
        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
        }
        if (!this._settings.get_boolean('show-weather')) {
            this._setStatus('idle');
            return;
        }
        if (this._settings.get_boolean('weather-auto')) {
            this._locateAuto();
        } else {
            const name = this._settings.get_string('weather-city');
            if (!name) {
                this._setStatus('no-location');
                return;
            }
            this._setLocation(name,
                this._settings.get_double('weather-latitude'),
                this._settings.get_double('weather-longitude'));
        }
    }

    async _locateAuto() {
        this._setStatus('locating');
        const cancel = new Gio.Cancellable();
        this._cancel = cancel;
        try {
            this._gclue ??= await Geoclue.Simple.new('org.gnome.Shell', Geoclue.AccuracyLevel.CITY, cancel);
            if (cancel.is_cancelled())
                return;
            const loc = this._gclue.get_location();
            const city = this._world.find_nearest_city(loc.latitude, loc.longitude);
            this._setLocation(city?.get_name() ?? '', loc.latitude, loc.longitude);
            // acompanha mudanças grandes de local (viagem)
            if (!this._gclueWatched) {
                this._gclueWatched = true;
                this._gclue.connectObject('notify::location', () => {
                    if (this._settings.get_boolean('weather-auto') && this._settings.get_boolean('show-weather'))
                        this._configure();
                }, this);
            }
        } catch (e) {
            if (!cancel.is_cancelled()) {
                console.log(`taskbar: clima sem local automático: ${e.message}`);
                this._setStatus('no-location');
            }
        }
    }

    _setLocation(name, lat, lon) {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._cityName = name;
        this._info.set_location(GWeather.Location.new_detached(name, null, lat, lon));
        this.status = 'loading';
        this.update();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, UPDATE_SECONDS, () => {
            this.update();
            return GLib.SOURCE_CONTINUE;
        });
    }

    update() {
        if (this.status === 'loading' || this.status === 'ready' || this.status === 'error') {
            if (this.status === 'error')
                this.status = 'loading';
            this._info.update();
        }
    }

    destroy() {
        this._cancel?.cancel();
        if (this._timer)
            GLib.source_remove(this._timer);
        this._settings.disconnectObject(this);
        this._info.disconnectObject(this);
        this._gclue?.disconnectObject(this);
        this._listeners.clear();
    }
}
