#!/usr/bin/env python3
# Ventana de OBSERVACIÓN para la prueba del control remoto en Wayland: enseña (en JSON, por la salida estándar) lo que recibe de verdad
# una aplicación de GNOME: entrada y movimiento del puntero, botones, rueda y teclas. Se cierra sola (90 s o el primer argumento).
import json, sys
import gi
gi.require_version('Gtk', '4.0')
from gi.repository import Gtk, GLib

def emit(**k):
    print(json.dumps(k), flush=True)

class App(Gtk.Application):
    def __init__(self):
        super().__init__(application_id='org.humblechat.RcProbe')

    def do_activate(self):
        win = Gtk.ApplicationWindow(application=self, title='HumbleChat · prueba del control remoto (se cierra sola)')
        win.set_default_size(720, 460)
        area = Gtk.DrawingArea()
        area.set_hexpand(True); area.set_vexpand(True)
        win.set_child(area)

        motion = Gtk.EventControllerMotion()
        motion.connect('enter', lambda c, x, y: emit(e='enter', x=x, y=y))
        motion.connect('leave', lambda c: emit(e='leave'))
        motion.connect('motion', lambda c, x, y: emit(e='motion', x=x, y=y))
        area.add_controller(motion)

        click = Gtk.GestureClick()
        click.set_button(0)
        click.connect('pressed', lambda g, n, x, y: emit(e='press', b=g.get_current_button(), x=x, y=y))
        click.connect('released', lambda g, n, x, y: emit(e='release', b=g.get_current_button(), x=x, y=y))
        area.add_controller(click)

        scroll = Gtk.EventControllerScroll.new(Gtk.EventControllerScrollFlags.BOTH_AXES)
        scroll.connect('scroll', lambda c, dx, dy: (emit(e='scroll', dx=dx, dy=dy), False)[1])
        area.add_controller(scroll)

        key = Gtk.EventControllerKey()
        key.connect('key-pressed', lambda c, kv, kc, st: (emit(e='key', down=1, keyval=kv, keycode=kc), False)[1])
        key.connect('key-released', lambda c, kv, kc, st: emit(e='key', down=0, keyval=kv, keycode=kc))
        win.add_controller(key)

        win.connect('notify::is-active', lambda w, p: emit(e='active', v=bool(w.is_active())))
        win.connect('map', lambda w: emit(e='ready', w=area.get_width(), h=area.get_height()))
        win.present()
        GLib.timeout_add_seconds(int(sys.argv[1]) if len(sys.argv) > 1 else 90, lambda: (self.quit(), False)[1])

App().run([])
