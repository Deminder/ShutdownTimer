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
  getSliderMinutesFromSettings,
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

// Wait for the last scroll or key change before starting the timer
const APPLY_DELAY_MS = 700;

/**
 * Create a menu item with a slider for the `shutdown` or `wake` time.
 *
 * @param {object} settings the extension settings
 * @param {string} settingsPrefix `shutdown` or `wake`
 * @param {boolean} [activate] whether clicking the item activates it
 * @returns {Array} the menu item and its slider
 */
export function createSliderItem(settings, settingsPrefix, activate = false) {
  const valueName = `${settingsPrefix}-slider-value`;
  const sliderValue = settings.get_double(valueName) / 100.0;
  const item = new PopupMenu.PopupBaseMenuItem({ activate });
  const sliderIcon = new St.Icon({
    icon_name:
      settingsPrefix === 'wake' ? 'alarm-symbolic' : 'system-shutdown-symbolic',
    style_class: 'popup-menu-icon',
  });
  item.add_child(sliderIcon);
  const slider = new Slider.Slider(sliderValue);
  slider.connect('notify::value', () => {
    const v = slider.value * 100;
    if (v !== settings.get_double(valueName)) settings.set_double(valueName, v);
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
 * The owner shows `headerSubtitle()` in the menu header.
 *
 * Signals: `shutdown` (shutdown, action), `wake` (wake), `open-preferences`,
 * `header-changed`
 */
export class TimerControls extends PopupMenu.PopupMenuSection {
  constructor({ settings }) {
    super();
    this._settings = settings;
    this._sliderDragging = false;
    this._applyTimeoutId = 0;
    this._settingSlider = false;
    this._mode = getShutdownScheduleFromSettings(settings).mode;
    this._updatingSwitcherState = false;
    this._controlsNextToSlider = false;
    this.timeText = '';

    this.sliderItems = {};
    this.sliders = {};
    ['shutdown', 'wake'].forEach(prefix => {
      const [item, slider] = createSliderItem(
        settings,
        prefix,
        prefix === 'shutdown'
      );
      this.sliderItems[prefix] = item;
      this.sliders[prefix] = slider;
    });

    // start/stop the timer when the shutdown slider is changed (optional)
    const slider = this.sliders['shutdown'];
    slider.connect('drag-begin', () => {
      this._sliderDragging = true;
      this._clearApplyTimeout();
    });
    slider.connect('drag-end', () => {
      this._sliderDragging = false;
      this._applySlider();
    });
    slider.connect('notify::value', () => {
      if (this._settingSlider || this._sliderDragging) return;
      this._clearApplyTimeout();
      this._applyTimeoutId = setTimeout(() => {
        this._applyTimeoutId = 0;
        this._applySlider();
      }, APPLY_DELAY_MS);
    });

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
    // Toggle the shutdown timer when the slider row is clicked, without
    // closing the menu. The slider is drag-only and the settings button
    // opens the preferences, so clicks on them must not toggle.
    this.sliderItems['shutdown'].activate = event => {
      const source = event?.get_source?.();
      if (
        source === this.sliders['shutdown'] ||
        source === this.switcherSettingsButton
      )
        return;
      this.switcher.toggle();
    };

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
    this._updateTimeText();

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
        ],
        () => this._updateTimeText(),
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
          'shutdown-activate-on-slider-value',
          'show-shutdown-time-selection-value',
          'show-shutdown-toggle-value',
          'move-shutdown-toggle-next-to-slider-value',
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

    // Place the toggle and settings button next to the slider
    const showTimeSelection = this._settings.get_boolean(
      'show-shutdown-time-selection-value'
    );
    const showToggle = this._settings.get_boolean('show-shutdown-toggle-value');
    const showSettings =
      foregroundActive() && this._settings.get_boolean('show-settings-value');
    const controlsNextToSlider = this._settings.get_boolean(
      'move-shutdown-toggle-next-to-slider-value'
    );
    const nextToSlider =
      controlsNextToSlider && this.sliderItems['shutdown'].visible;
    if (nextToSlider !== this._controlsNextToSlider) {
      this._placeControls(nextToSlider);
      this._controlsNextToSlider = nextToSlider;
    }

    this.switcher.label.visible = showTimeSelection;
    this.switcher._switch.visible = showToggle;
    this.switcher.visible =
      !nextToSlider && (showToggle || showTimeSelection || showSettings);
    this.switcherSettingsButton.visible = showSettings;
    this.emit('header-changed');
  }

  /**
   * Move the shutdown toggle and settings button between the switch line
   * and the slider row.
   *
   * @param {boolean} nextToSlider true to place them next to the slider
   */
  _placeControls(nextToSlider) {
    const switcher = this.switcher;
    const toggle = switcher._switch;
    const settingsButton = this.switcherSettingsButton;
    const sliderRow = this.sliderItems['shutdown'];
    if (nextToSlider) {
      switcher.remove_child(settingsButton);
      switcher._statusBin.child = null;
      sliderRow.add_child(toggle);
      sliderRow.add_child(settingsButton);
    } else {
      sliderRow.remove_child(toggle);
      sliderRow.remove_child(settingsButton);
      switcher._statusBin.child = toggle;
      switcher.add_child(settingsButton);
    }
  }

  /**
   * Whether the shutdown time of the slider is shown in the menu header.
   * This happens when the shutdown controls are shown next to the slider,
   * which needs the slider to be visible.
   *
   * @returns {boolean}
   */
  get timeInHeader() {
    return (
      this._settings.get_boolean('move-shutdown-toggle-next-to-slider-value') &&
      this._settings.get_boolean('show-shutdown-time-selection-value') &&
      this._settings.get_boolean('show-shutdown-slider-value')
    );
  }

  /**
   * The subtitle of the menu header: the scheduled shutdown and wake,
   * and the shutdown time of the slider in the last line (optional).
   *
   * @param {object} info the schedule info of `ShutdownTimerIndicator`
   * @returns {string}
   */
  headerSubtitle(info) {
    const lines = [info.internalShutdown.label, info.externalWake.label];
    if (this.timeInHeader) lines.push(this.timeText);
    return lines.filter(v => !!v).join('\n');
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

    if (this._settings.get_boolean('show-shutdown-absolute-timer-value')) {
      this._updateTimeText();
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

  // Start the timer, or stop it if the slider is at 0
  _applySlider() {
    this._clearApplyTimeout();
    if (!this._settings.get_boolean('shutdown-activate-on-slider-value'))
      return;
    // Less than one minute counts as 0: never start an instant shutdown
    const on =
      this.sliders['shutdown'].value > 0 &&
      getSliderMinutesFromSettings(this._settings, 'shutdown') >= 1;
    if (on) this.emit('shutdown', true, this._mode);
    else if (this.switcher.state) this.emit('shutdown', false, this._mode);
  }

  _clearApplyTimeout() {
    if (this._applyTimeoutId) {
      clearTimeout(this._applyTimeoutId);
      this._applyTimeoutId = 0;
    }
  }

  _updateTimeText() {
    const text = shutdownTimeString(this._settings);
    this.timeText = this._settings.get_boolean('root-mode-value')
      ? _('%s (protect)').format(text)
      : text;
    this.switcher.label.text = this.timeText;
    this.emit('header-changed');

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
    this._clearApplyTimeout();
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
