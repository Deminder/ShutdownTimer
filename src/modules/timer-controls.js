// SPDX-FileCopyrightText: 2023 Deminder <tremminder@gmail.com>
// SPDX-FileCopyrightText: 2026 Melih Cimen
// SPDX-License-Identifier: GPL-3.0-or-later

import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';

import { gettext as _ } from './translation.js';
import {
  foregroundActive,
  observeForegroundActive,
  unobserveForegroundActive,
} from './session-mode-aware.js';
import {
  getShutdownScheduleFromSettings,
  shutdownTimeString,
  wakeTimeString,
} from './schedule-info.js';
import { logDebug } from './util.js';
import {
  WAKE_ACTIONS,
  actionLabel,
  ACTIONS,
  mapLegacyAction,
} from '../dbus-service/action.js';

/**
 * Create a menu item with a slider for the `shutdown` or `wake` time.
 *
 * @param {object} settings the extension settings
 * @param {string} settingsPrefix `shutdown` or `wake`
 * @returns {Array} the menu item and its slider
 */
export function createSliderItem(settings, settingsPrefix) {
  const valueName = `${settingsPrefix}-slider-value`;
  const sliderValue = settings.get_double(valueName) / 100.0;
  const item = new PopupMenu.PopupBaseMenuItem({ activate: false });
  const sliderIcon = new St.Icon({
    icon_name:
      settingsPrefix === 'wake' ? 'alarm-symbolic' : 'system-shutdown-symbolic',
    style_class: 'popup-menu-icon',
  });
  item.add_child(sliderIcon);
  const slider = new Slider.Slider(sliderValue);
  slider.connect('notify::value', () => {
    const v = slider.value * 100;
    if (v !== settings.get_double(valueName))
      settings.set_double(valueName, v);
  });
  item.add_child(slider);
  return [item, slider];
}

/**
 * The menu items that control the wake/shutdown action time and mode:
 * a switch to start/stop the timer, the shutdown slider and modes,
 * and the wake slider and modes.
 *
 * Used in the quick settings menu and in the power menu.
 * With `showStatus` (the power menu has no header), the switch label shows
 * the scheduled shutdown while the timer runs.
 *
 * Signals: `shutdown` (shutdown, action), `wake` (wake), `open-preferences`
 */
export class TimerControls extends PopupMenu.PopupMenuSection {
  constructor({ settings, showStatus = false }) {
    super();
    this._settings = settings;
    this._showStatus = showStatus;
    this._sliderDragging = false;
    this._sliderChangedAt = 0;
    this._settingSlider = false;
    this._mode = getShutdownScheduleFromSettings(settings).mode;
    this._updatingSwitcherState = false;

    this.sliderItems = {};
    this.sliders = {};
    ['shutdown', 'wake'].forEach(prefix => {
      const [item, slider] = createSliderItem(settings, prefix);
      this.sliderItems[prefix] = item;
      this.sliders[prefix] = slider;
    });
    if (showStatus) {
      // While the shutdown slider moves, show the time it is set to
      const slider = this.sliders['shutdown'];
      slider.connect('drag-begin', () => {
        this._sliderDragging = true;
      });
      slider.connect('drag-end', () => {
        this._sliderDragging = false;
        this._sliderChangedAt = Date.now();
      });
      slider.connect('notify::value', () => {
        if (this._settingSlider) return;
        this._sliderChangedAt = Date.now();
        this._updateSwitchLabel();
      });
    }

    // start/stop shutdown timer
    this.switcher = new PopupMenu.PopupSwitchMenuItem('', false);
    this.switcher.connect('toggled', () => {
      if (!this._updatingSwitcherState) {
        this.emit('shutdown', this.switcher.state, this._mode);
      }
    });
    this.switcherSettingsButton = new St.Button({
      reactive: true,
      can_focus: true,
      track_hover: true,
      accessible_name: _('Settings'),
      style_class: 'icon-button settings-button',
    });
    this.switcherSettingsButton.child = new St.Icon({
      icon_name: 'applications-system-symbolic',
    });
    this.switcherSettingsButton.connect('clicked', () =>
      this.emit('open-preferences')
    );
    this.switcher.add_child(this.switcherSettingsButton);

    this.addMenuItem(this.switcher);
    // make switcher toggle without popup menu closing
    this.switcher.activate = __ => {
      if (this.switcher._switch.mapped) {
        this.switcher.toggle();
      }
    };
    this.addMenuItem(this.sliderItems['shutdown']);

    this.modeItems = Object.keys(ACTIONS).map(action => {
      const modeItem = new PopupMenu.PopupMenuItem(actionLabel(action));
      modeItem.connect('activate', () => {
        this.emit('shutdown', true, action);
      });
      this.addMenuItem(modeItem);
      return [action, modeItem];
    });

    this.wakeItems = [
      new PopupMenu.PopupSeparatorMenuItem(),
      this.sliderItems['wake'],
      ...Object.keys(WAKE_ACTIONS).map(action => {
        const modeItem = new PopupMenu.PopupMenuItem(actionLabel(action));
        if (action === 'wake') {
          this.wakeModeItem = modeItem;
        }
        modeItem.connect('activate', () =>
          this.emit('wake', action === 'wake')
        );
        return modeItem;
      }),
    ];
    this.wakeItems.forEach(item => {
      this.addMenuItem(item);
    });

    this._updateWakeModeItem();
    this._updateSwitchLabel();

    // handlers for changed values in settings
    this._settingsHandlerIds = [
      [
        [
          'shutdown-max-timer-value',
          'nonlinear-shutdown-slider-value',
          'shutdown-ref-timer-value',
          'show-shutdown-absolute-timer-value',
          'root-mode-value',
          'shutdown-slider-value',
          'shutdown-mode-value',
          'shutdown-timestamp-value',
        ],
        () => this._updateSwitchLabel(),
      ],
      [
        [
          'wake-max-timer-value',
          'wake-ref-timer-value',
          'show-wake-absolute-timer-value',
          'nonlinear-wake-slider-value',
          'wake-slider-value',
        ],
        () => this._updateWakeModeItem(),
      ],
      [['shutdown-slider-value'], () => this._updateSlider('shutdown')],
      [['wake-slider-value'], () => this._updateSlider('wake')],
      [
        [
          'show-wake-items-value',
          'show-shutdown-mode-value',
          'show-shutdown-slider-value',
          'show-wake-slider-value',
          'show-settings-value',
        ],
        () => this.sync(),
      ],
    ]
      .flatMap(([names, func]) => names.map(n => [n, func]))
      .map(([name, func]) => settings.connect(`changed::${name}`, func));

    observeForegroundActive(this, () => this.sync());

    // The menu may be destroyed first (when logging out)
    this._actorDestroyed = false;
    this.actor.connect('destroy', () => {
      this._actorDestroyed = true;
      this._disconnect();
    });
  }

  /**
   * Show or hide the items as set in the display settings.
   */
  sync() {
    // Update wake mode items
    this.wakeItems.forEach(item => {
      item.visible = this._settings.get_boolean('show-wake-items-value');
    });
    this._onShowSliderChanged('wake');

    // Update shutdown mode items
    const activeActions = this._settings
      .get_string('show-shutdown-mode-value')
      .split(',')
      .map(s => mapLegacyAction(s.trim()))
      .filter(action => action in ACTIONS);
    logDebug('[timer-controls]', activeActions);
    this.modeItems.forEach(([action, item]) => {
      const position = activeActions.indexOf(action);
      if (position > -1) {
        this.moveMenuItem(item, position + 2);
      }
      item.visible = position > -1;
    });

    this._onShowSliderChanged('shutdown');

    this.switcherSettingsButton.visible =
      foregroundActive() && this._settings.get_boolean('show-settings-value');
  }

  /**
   * Show the current schedule: the selected shutdown mode and the switch state.
   *
   * @param {object} info the schedule info of `ShutdownTimerIndicator`
   */
  update(info) {
    const schedule = info.internalShutdown;
    this._mode = schedule.mode;

    // Update selected shutdown mode
    this.modeItems.forEach(([mode, item]) => {
      item.setOrnament(
        mode === schedule.mode
          ? PopupMenu.Ornament.DOT
          : PopupMenu.Ornament.NONE
      );
    });

    // Update toggle state of switcher
    this._updatingSwitcherState = true;
    this.switcher.setToggleState(
      schedule.scheduled || info.state !== 'inactive'
    );
    this._updatingSwitcherState = false;

    if (
      this._showStatus ||
      this._settings.get_boolean('show-shutdown-absolute-timer-value')
    ) {
      this._updateSwitchLabel();
    }
    if (this._settings.get_boolean('show-wake-absolute-timer-value')) {
      this._updateWakeModeItem();
    }
  }

  // update timer value if slider has changed
  _updateSlider(prefix) {
    this._settingSlider = true;
    this.sliders[prefix].value =
      this._settings.get_double(`${prefix}-slider-value`) / 100.0;
    this._settingSlider = false;
  }

  get _sliderChanging() {
    return this._sliderDragging || Date.now() - this._sliderChangedAt < 2000;
  }

  _updateSwitchLabel() {
    const schedule = getShutdownScheduleFromSettings(this._settings);
    if (this._showStatus && schedule.scheduled && !this._sliderChanging) {
      // For example "46 mins until shutdown"
      this.switcher.label.text = schedule.label;
    } else {
      const text = shutdownTimeString(this._settings);
      this.switcher.label.text = this._settings.get_boolean('root-mode-value')
        ? _('%s (protect)').format(text)
        : text;
    }

    if (this._settings.get_string('wake-ref-timer-value') === 'shutdown') {
      this._updateWakeModeItem();
    }
  }

  _updateWakeModeItem() {
    this.wakeModeItem.label.text = wakeTimeString(this._settings);
  }

  _onShowSliderChanged(settingsPrefix) {
    this.sliderItems[settingsPrefix].visible =
      (settingsPrefix !== 'wake' ||
        this._settings.get_boolean('show-wake-items-value')) &&
      this._settings.get_boolean(`show-${settingsPrefix}-slider-value`);
  }

  _disconnect() {
    if (!this._settingsHandlerIds) return;
    unobserveForegroundActive(this);
    this._settingsHandlerIds.forEach(handlerId => {
      this._settings.disconnect(handlerId);
    });
    this._settingsHandlerIds = null;
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._disconnect();
    destroySection(this, () => super.destroy());
  }
}

/**
 * Destroy a menu section, also if its actor is already gone.
 * When logging out, GNOME Shell may destroy a menu before its sections.
 *
 * @param {PopupMenu.PopupMenuSection} section with an `_actorDestroyed` flag
 * @param {Function} superDestroy the `destroy` of `PopupMenuSection`
 */
export function destroySection(section, superDestroy) {
  if (section._actorDestroyed) {
    Main.sessionMode.disconnectObject(section);
    section.emit('destroy');
  } else {
    superDestroy();
  }
}
