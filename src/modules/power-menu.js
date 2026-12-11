// SPDX-FileCopyrightText: 2026 Melih Cimen
// SPDX-License-Identifier: GPL-3.0-or-later

import GLib from 'gi://GLib';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';

import { gettext as _, pgettext as C_ } from './translation.js';
import {
  durationString,
  getSliderMinutesFromSettings,
} from './schedule-info.js';
import { foregroundActive } from './session-mode-aware.js';
import { WAKE_ACTIONS, actionLabel } from '../dbus-service/action.js';

// Delay after a keyboard or scroll change before (re)starting the timer
const APPLY_DELAY_MS = 700;

/**
 * Shutdown timer controls for the system (power) menu, shown below "Log Out".
 *
 * Moving the shutdown slider away from 0 starts the timer with the selected
 * shutdown mode. Moving it back to 0 stops the timer.
 * The wake items are the same as in the quick settings menu.
 */
export class PowerMenuTimer extends PopupMenu.PopupMenuSection {
  constructor({ item, settings }) {
    super();
    this._item = item;
    this._settings = settings;
    this._dragging = false;
    this._updating = false;
    this._applyTimeoutId = 0;
    this.attached = false;
    this._menu = null;
    this._separator = null;

    this.addMenuItem(this._createShutdownRow());
    this._wakeItems = this._createWakeItems();
    this._wakeItems.forEach(wakeItem => this.addMenuItem(wakeItem));
  }

  get enabled() {
    return this._settings.get_boolean('show-power-menu-value');
  }

  /**
   * Add this section to the system menu and keep it at the chosen position.
   *
   * @param {PopupMenu.PopupMenu} menu the system (power) menu
   */
  attach(menu) {
    this._menu = menu;
    menu.addMenuItem(this);
    this.attached = true;
    this._placementHandlerIds = [
      'show-power-menu-value',
      'power-menu-position-value',
      'show-power-menu-separator-value',
    ].map(key =>
      this._settings.connect(`changed::${key}`, () => this._place())
    );
    this._place();
  }

  // Move the timer and its separator line to the chosen position
  _place() {
    const showSeparator =
      this.enabled &&
      this._settings.get_boolean('show-power-menu-separator-value');
    if (showSeparator && !this._separator) {
      this._separator = new PopupMenu.PopupSeparatorMenuItem();
      this._menu.addMenuItem(this._separator);
    } else if (!showSeparator && this._separator) {
      // GNOME shows separators again when the menu opens, so remove it
      this._separator.destroy();
      this._separator = null;
    }

    const items = this._menu
      ._getMenuItems()
      .filter(i => i !== this && i !== this._separator);
    const position = this._settings.get_string('power-menu-position-value');
    // The power menu has one line: between "Power Off" and "Log Out"
    const lineIndex = items.findIndex(
      i => i instanceof PopupMenu.PopupSeparatorMenuItem
    );
    let anchor = null; // null: at the end of the menu
    let lineAbove = true; // our line above the timer, else below it
    if (position === 'top') {
      anchor = items[0] ?? null;
      lineAbove = false;
    } else if (position === 'below-power-off' && lineIndex >= 0) {
      anchor = items[lineIndex];
    } else if (position === 'above-log-out' && lineIndex >= 0) {
      anchor = items[lineIndex + 1] ?? null;
      lineAbove = false;
    }

    const actors = (
      lineAbove ? [this._separator, this] : [this, this._separator]
    )
      .filter(i => i)
      .map(i => i.actor);
    const box = this._menu.box;
    actors.forEach(actor => {
      if (anchor) box.set_child_below_sibling(actor, anchor.actor);
      else box.set_child_above_sibling(actor, null);
    });

    // GNOME updates separator lines only when the menu opens
    this._menu
      ._getMenuItems()
      .filter(i => i instanceof PopupMenu.PopupSeparatorMenuItem)
      .forEach(i => this._menu._updateSeparatorVisibility(i));
  }

  _createShutdownRow() {
    const row = new PopupMenu.PopupBaseMenuItem({
      activate: false,
      style_class: 'power-menu-timer-row',
    });
    row.add_child(
      new St.Icon({
        icon_name: 'system-shutdown-symbolic',
        style_class: 'popup-menu-icon',
      })
    );
    const slider = new Slider.Slider(0);
    slider.x_expand = true;
    slider.y_align = Clutter.ActorAlign.CENTER;
    slider.accessible_name = _('Shutdown Timer');
    row.add_child(slider);

    this._label = new St.Label({
      y_align: Clutter.ActorAlign.CENTER,
      style_class: 'power-menu-timer-label',
    });
    row.add_child(this._label);

    this._settingsButton = new St.Button({
      reactive: true,
      can_focus: true,
      track_hover: true,
      accessible_name: _('Settings'),
      style_class: 'icon-button settings-button',
      child: new St.Icon({ icon_name: 'applications-system-symbolic' }),
    });
    this._settingsButton.connect('clicked', () => {
      Main.panel.closeQuickSettings();
      this._item.emit('open-preferences');
    });
    row.add_child(this._settingsButton);

    // Keyboard and scroll on the row move the slider
    row.connect('key-press-event', (__, event) =>
      slider.emit('key-press-event', event)
    );
    row.connect('scroll-event', (__, event) =>
      slider.emit('scroll-event', event)
    );

    slider.connect('drag-begin', () => {
      this._dragging = true;
      this._clearApplyTimeout();
    });
    slider.connect('drag-end', () => {
      this._dragging = false;
      this._apply();
    });
    slider.connect('notify::value', () => {
      if (this._updating) return;
      if (slider.value > 0)
        this._settings.set_double('shutdown-slider-value', slider.value * 100);
      this._updateLabel();
      if (!this._dragging) {
        this._clearApplyTimeout();
        this._applyTimeoutId = GLib.timeout_add(
          GLib.PRIORITY_DEFAULT,
          APPLY_DELAY_MS,
          () => {
            this._applyTimeoutId = 0;
            this._apply();
            return GLib.SOURCE_REMOVE;
          }
        );
      }
    });
    this._slider = slider;
    return row;
  }

  _createWakeItems() {
    const [sliderItem, slider] = this._item._createSliderItem('wake');
    this._wakeSliderItem = sliderItem;
    this._wakeSlider = slider;
    const modeItems = Object.keys(WAKE_ACTIONS).map(action => {
      const modeItem = new PopupMenu.PopupMenuItem(actionLabel(action));
      if (action === 'wake') this._wakeModeItem = modeItem;
      modeItem.connect('activate', () =>
        this._item.emit('wake', action === 'wake')
      );
      return modeItem;
    });
    return [new PopupMenu.PopupSeparatorMenuItem(), sliderItem, ...modeItems];
  }

  // Less than one minute counts as off: never start an instant shutdown
  get _sliderOn() {
    return (
      this._slider.value > 0 &&
      getSliderMinutesFromSettings(this._settings, 'shutdown') >= 1
    );
  }

  get _changing() {
    return this._dragging || this._applyTimeoutId !== 0;
  }

  _apply() {
    this._clearApplyTimeout();
    const schedule = this._item.info.internalShutdown;
    if (this._sliderOn) {
      this._item.emit('shutdown', true, schedule.mode);
    } else if (schedule.scheduled) {
      this._item.emit('shutdown', false, schedule.mode);
    }
    this.sync();
  }

  _clearApplyTimeout() {
    if (this._applyTimeoutId) {
      GLib.source_remove(this._applyTimeoutId);
      this._applyTimeoutId = 0;
    }
  }

  _updateLabel() {
    const schedule = this._item.info.internalShutdown;
    if (this._changing) {
      this._label.text = this._sliderOn ? this._item.shutdownTimeStr : '';
    } else if (schedule.scheduled) {
      this._label.text = this._settings.get_boolean(
        'show-shutdown-absolute-timer-value'
      )
        ? GLib.DateTime.new_from_unix_utc(schedule.deadline)
            .to_local()
            .format(C_('absolute time notation', '%a, %R'))
        : durationString(schedule.secondsLeft);
    } else {
      this._label.text = '';
    }
    // Give the slider the full width while no time is shown
    this._label.visible = this._label.text !== '';
  }

  /**
   * Update the slider position, label and visible items.
   */
  sync() {
    this.actor.visible = this.enabled;
    if (!this._changing) {
      // The slider shows the timer value only while the timer runs
      const schedule = this._item.info.internalShutdown;
      this._updating = true;
      this._slider.value = schedule.scheduled
        ? this._settings.get_double('shutdown-slider-value') / 100
        : 0;
      this._updating = false;
    }
    this._updateLabel();

    this._settingsButton.visible =
      foregroundActive() && this._settings.get_boolean('show-settings-value');

    const showWake = this._settings.get_boolean('show-wake-items-value');
    this._wakeItems.forEach(wakeItem => {
      wakeItem.visible = showWake;
    });
    this._wakeSliderItem.visible =
      showWake && this._settings.get_boolean('show-wake-slider-value');
  }

  updateWakeSlider() {
    this._wakeSlider.value =
      this._settings.get_double('wake-slider-value') / 100.0;
  }

  updateWakeModeItem(text) {
    this._wakeModeItem.label.text = text;
  }

  destroy() {
    this._clearApplyTimeout();
    this._placementHandlerIds?.forEach(id => this._settings.disconnect(id));
    this._placementHandlerIds = null;
    this._separator?.destroy();
    this._separator = null;
    super.destroy();
  }
}

/**
 * Add the power menu timer to the system (power) menu.
 *
 * Quick settings may not be set up yet when the extension is enabled,
 * so this waits for the system menu for up to 10 seconds.
 *
 * @returns {Function} cancels the wait if it is still running
 */
export function addToPowerMenu(powerMenuTimer, onAttached) {
  let tries = 0;
  let timeoutId = 0;
  const attach = () => {
    const menu =
      Main.panel.statusArea.quickSettings?._system?._systemItem?.menu;
    if (menu) {
      powerMenuTimer.attach(menu);
      onAttached();
      return true;
    }
    return false;
  };
  if (!attach()) {
    timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
      if (attach() || ++tries >= 100) {
        timeoutId = 0;
        return GLib.SOURCE_REMOVE;
      }
      return GLib.SOURCE_CONTINUE;
    });
  }
  return () => {
    if (timeoutId) {
      GLib.source_remove(timeoutId);
      timeoutId = 0;
    }
  };
}
