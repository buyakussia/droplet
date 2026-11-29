// Перетаскивание файлов с полки наружу — в папку, браузер, мессенджер.
//
// GNOME Shell не умеет сам начинать перетаскивание в окна приложений. Поэтому, когда файл
// тянут с полки, запускается крошечная карточка (helper/drag.js, GTK 4) прямо под курсором,
// а нажатая кнопка мыши «передаётся» ей: расширение через виртуальное устройство отпускает
// кнопку над каплей и снова нажимает её над карточкой. Пользователь просто продолжает тянуть.
// Если передать нажатие не удалось, карточка остаётся под курсором — её можно перетащить.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const APP_ID = 'io.github.buyakussia.DropletDrag';
const HELPER = Gio.File.new_for_uri(import.meta.url).get_parent().get_parent().get_child('helper').get_child('drag.js').get_path();

let virtualPointer = null;

function pointerDevice() {
    if (!virtualPointer) {
        const seat = Clutter.get_default_backend().get_default_seat();
        virtualPointer = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    }
    return virtualPointer;
}

/**
 * Начать перетаскивание файлов наружу.
 * @param {string[]} uris
 * @param {Function} onShown — карточка появилась (свернуть каплю)
 */
/** «Передать» нажатую кнопку карточке: отпустить над каплей и снова нажать над окном. */
function pressOnCard() {
    const [x, y, mods] = global.get_pointer();
    if (GLib.getenv('DROPLET_DEBUG'))
        log(`droplet: dragout re-press button1=${Boolean(mods & Clutter.ModifierType.BUTTON1_MASK)}`);
    if (!(mods & Clutter.ModifierType.BUTTON1_MASK))
        return;   // кнопку уже отпустили — карточка просто останется под курсором
    const dev = pointerDevice();
    const now = GLib.get_monotonic_time();
    // окно передвинули под неподвижный курсор — «шевелим» курсор на месте,
    // чтобы GNOME заметил, что под ним теперь карточка, и нажатие ушло ей
    dev.notify_button(now, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED);
    dev.notify_absolute_motion(now + 500, x + 1, y);
    dev.notify_absolute_motion(now + 1000, x, y);
    dev.notify_button(now + 2000, Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED);
}

export function startDragOut(uris, onShown) {
    if (!uris.length)
        return;
    let proc;
    try {
        proc = Gio.Subprocess.new(['gjs', '-m', HELPER, ...uris], Gio.SubprocessFlags.STDOUT_PIPE);
    } catch (e) {
        logError(e, 'droplet: drag helper');
        return;
    }
    const display = global.display;
    let done = false;
    const finish = () => {
        done = true;
        display.disconnect(id);
        GLib.source_remove(timeout);
    };
    const pid = Number(proc.get_identifier());
    // карточка пишет «painted», когда нарисована: только тогда она примет нажатие
    let painted = false, onPainted = null;
    const lines = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()});
    const readLine = () => lines.read_line_async(GLib.PRIORITY_DEFAULT, null, (st, res) => {
        let line;
        try {
            [line] = st.read_line_finish_utf8(res);
        } catch (e) {
            return;
        }
        if (line === null)
            return;
        if (line.includes('painted')) {
            painted = true;
            onPainted?.();
        }
        readLine();
    });
    readLine();
    const isOurs = win => win.get_wm_class() === APP_ID || win.get_gtk_application_id?.() === APP_ID || win.get_pid() === pid;
    // в Wayland имя окна приходит не сразу — узнаём «своё» окно в момент показа
    const id = display.connect('window-created', (_d, win) => {
        if (done)
            return;
        const sid = win.connect('shown', () => {
            win.disconnect(sid);
            if (done || !isOurs(win))
                return;
            finish();
            onWindow(win);
        });
    });
    const onWindow = win => {
        // GNOME сам расставляет новое окно при показе — переставляем его после этого
        const moveUnderPointer = () => {
            const [px, py] = global.get_pointer();
            const rect = win.get_frame_rect();
            win.move_frame(true, Math.round(px - rect.width / 2), Math.round(py - rect.height / 2));
        };
        let tries = 0;
        const place = () => {
            win.make_above();
            moveUnderPointer();
            const rect = win.get_frame_rect();
            const [px, py] = global.get_pointer();
            if (GLib.getenv('DROPLET_DEBUG'))
                log(`droplet: dragout try=${tries} rect=${rect.x},${rect.y} ${rect.width}x${rect.height} pointer=${px},${py}`);
            const under = px >= rect.x && px < rect.x + rect.width && py >= rect.y && py < rect.y + rect.height;
            if (!under && ++tries < 20)
                return GLib.SOURCE_CONTINUE;   // ещё не встало — пробуем снова
            onShown?.();
            // ждём, пока под курсором окажется именно карточка: капля ещё сворачивается
            // и лежит поверх окон — нажатие ушло бы ей
            let waits = 0;
            const handOver = () => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
                const [x, y] = global.get_pointer();
                const picked = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
                const actor = win.get_compositor_private();
                const onCard = picked && actor && (picked === actor || actor.contains(picked));
                if (!onCard && ++waits < 40)
                    return GLib.SOURCE_CONTINUE;
                pressOnCard();
                return GLib.SOURCE_REMOVE;
            });
            if (painted)
                handOver();
            else
                onPainted = handOver;
            return GLib.SOURCE_REMOVE;
        };
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, place);
    };
    const timeout = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 5, () => {
        if (!done) {
            done = true;
            display.disconnect(id);
            proc.force_exit();
        }
        return GLib.SOURCE_REMOVE;
    });
}

export function dropVirtualPointer() {
    virtualPointer?.run_dispose?.();
    virtualPointer = null;
}
