// SPDX-FileCopyrightText: 2023 Deminder <tremminder@gmail.com>
// SPDX-License-Identifier: GPL-3.0-or-later

import GObject from 'gi://GObject';
import St from 'gi://St';
import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

import { InfoFetcher } from './info-fetcher.js';
import { PowerMenuItem, addToPowerMenu } from './power-menu.js';
import { Textbox } from './text-box.js';
import { TimerControls } from './timer-controls.js';
import { gettext as _ } from './translation.js';
import * as SessionModeAware from './session-mode-aware.js';
import {
  ShutdownTimerName,
  ShutdownTimerObjectPath,
} from '../dbus-service/shutdown-timer-dbus.js';

import {
  durationString,
  getShutdownScheduleFromSettings,
  shutdownTimeString,
  ScheduleInfo,
} from './schedule-info.js';

import { logDebug, proxyPromise } from './util.js';
import { actionLabel } from '../dbus-service/action.js';

/**
 * The ShutdownTimerItem controls wake/shutdown action time and mode
 * with the `TimerControls` in its menu.
 * Additionally, it shows wake and external/internal shutdown schedules.
 *
 * The external schedule of the `shutdown` command is fetched by the InfoFetcher.
 * Note that there is no external schedule for `suspend`.
 */
const ShutdownTimerItem = GObject.registerClass(
  {
    Properties: {
      'shutdown-text': GObject.ParamSpec.string(
        'shutdown-text',
        '',
        '',
        GObject.ParamFlags.READWRITE,
        ''
      ),
      'indicator-icon-name': GObject.ParamSpec.string(
        'indicator-icon-name',
        '',
        '',
        GObject.ParamFlags.READWRITE,
        'go-down-symbolic'
      ),
    },
    Signals: {
      'open-preferences': {},
      shutdown: {
        param_types: [GObject.TYPE_BOOLEAN, GObject.TYPE_STRING],
      },
      wake: {
        param_types: [GObject.TYPE_BOOLEAN],
      },
    },
  },
  class ShutdownTimerItem extends QuickSettings.QuickMenuToggle {
    _init({ path, settings }) {
      const gicon = Gio.icon_new_for_string(
        `${path}/icons/shutdown-timer-symbolic.svg`
      );
      super._init({ gicon, accessible_name: _('Shutdown Timer') });
      this.info = {
        internalShutdown: getShutdownScheduleFromSettings(settings),
        externalShutdown: new ScheduleInfo({ external: true }),
        externalWake: new ScheduleInfo({ mode: 'wake' }),
        state: 'inactive',
      };
      this._settings = settings;
      this.shutdownTimerIcon = gicon;

      // submenu in status area menu with switch, sliders and modes
      this.controls = new TimerControls({ settings });
      this.controls.connect('shutdown', (__, shutdown, action) =>
        this.emit('shutdown', shutdown, action)
      );
      this.controls.connect('wake', (__, wake) => this.emit('wake', wake));
      this.controls.connect('open-preferences', () =>
        this.emit('open-preferences')
      );
      this.controls.connect('header-changed', () => this._updateHeader());
      this.menu.addMenuItem(this.controls);

      this._updateSubtitle();

      // handlers for changed values in settings
      const settingsHandlerIds = [
        [
          [
            'shutdown-max-timer-value',
            'nonlinear-shutdown-slider-value',
            'shutdown-ref-timer-value',
            'show-shutdown-absolute-timer-value',
            'root-mode-value',
            'shutdown-slider-value',
          ],
          () => {
            if (!this.info.internalShutdown.scheduled) {
              this._updateSubtitle();
            }
          },
        ],
        [['show-shutdown-indicator-value'], () => this.updateShutdownInfo()],
      ]
        .flatMap(([names, func]) => names.map(n => [n, func]))
        .map(([name, func]) =>
          this._settings.connect(`changed::${name}`, func)
        );

      this.connect('clicked', () => this.controls.switcher.toggle());
      const tickHandlerId = setInterval(() => this.updateShutdownInfo(), 1000);
      this.connect('destroy', () => {
        clearInterval(tickHandlerId);
        this.controls.destroy();
        settingsHandlerIds.forEach(handlerId => {
          this._settings.disconnect(handlerId);
        });
      });
    }

    updateShutdownInfo() {
      const schedule = this.info.internalShutdown;
      const externalSchedule = this.info.externalShutdown;
      const urgendSchedule = externalSchedule.isMoreUrgendThan(schedule)
        ? externalSchedule
        : schedule;
      const active = schedule.scheduled || this.info.state !== 'inactive';
      const showIndicator = this._settings.get_boolean(
        'show-shutdown-indicator-value'
      );

      // Update Indicator
      this.set({
        checked: active,
        shutdownText:
          urgendSchedule.scheduled && showIndicator
            ? urgendSchedule.secondsLeft > 0
              ? durationString(urgendSchedule.secondsLeft)
              : _('now')
            : '',
        indicatorIconName:
          showIndicator &&
          (this.info.internalShutdown.scheduled ||
            this.info.externalShutdown.scheduled)
            ? 'go-down-symbolic'
            : '',
      });

      // Update selected shutdown mode and switcher
      this.controls.update(this.info);

      // Update title with scheduled action
      this.title = actionLabel(schedule.mode);

      // Update long status description in menu
      this._updateHeader();
      this._updateSubtitle();
    }

    _updateHeader() {
      this.menu.setHeader(
        this.shutdownTimerIcon,
        _('Shutdown Timer'),
        this.controls.headerSubtitle(this.info)
      );
    }

    _updateSubtitle() {
      this.subtitle = this.info.internalShutdown.scheduled
        ? this._settings.get_boolean('show-shutdown-absolute-timer-value')
          ? this.info.internalShutdown.absoluteTimeString
          : durationString(this.info.internalShutdown.secondsLeft)
        : shutdownTimeString(this._settings);
    }
  }
);

export const ShutdownTimerIndicator = GObject.registerClass(
  {
    Properties: {
      'wake-minutes': GObject.ParamSpec.int(
        'wake-minutes',
        '',
        '',
        GObject.ParamFlags.READABLE,
        0
      ),
      'shutdown-minutes': GObject.ParamSpec.int(
        'shutdown-minutes',
        '',
        '',
        GObject.ParamFlags.READABLE,
        0
      ),
    },
    Signals: {
      'open-preferences': {},
      shutdown: {
        param_types: [GObject.TYPE_BOOLEAN, GObject.TYPE_STRING],
      },
      wake: {
        param_types: [GObject.TYPE_BOOLEAN],
      },
    },
  },
  class ShutdownTimerIndicator extends QuickSettings.SystemIndicator {
    _init({ path, settings }) {
      super._init();
      this._state = 'inactive';
      this._settings = settings;
      this._textbox = new Textbox({ settings });
      const item = new ShutdownTimerItem({ path, settings });
      // Shutdown timer in the power menu, used instead of the tile if enabled
      const powerMenuItem = new PowerMenuItem({ settings });
      powerMenuItem.update(item.info);
      const infoFetcher = new InfoFetcher();
      const proxyCancel = new Gio.Cancellable();
      this._sdtProxy = null;
      this._initProxy(item, this._textbox, infoFetcher, proxyCancel).catch(
        err => {
          if (!proxyCancel.is_cancelled()) console.error('[sdt-proxy]', err);
        }
      );
      // React to changes in external shutdown and wake schedule
      infoFetcher.connect('changed', () => this._syncShutdownInfo());
      this._infoFetcher = infoFetcher;
      this._shutdownTimerItem = item;
      this._powerMenuItem = powerMenuItem;

      [item, powerMenuItem].forEach(i =>
        i.connect('open-preferences', () => this.emit('open-preferences'))
      );
      this._cancelPowerMenu = addToPowerMenu(powerMenuItem, () =>
        this._syncPowerMenu()
      );
      const powerMenuHandlerId = settings.connect(
        'changed::show-power-menu-value',
        () => this._syncPowerMenu()
      );

      const icon = new St.Icon({ style_class: 'system-status-icon' });
      const updateIcon = () => {
        const name = item.indicatorIconName;
        icon.visible = !!name;
        if (icon.visible) icon.iconName = name;
        this._syncIndicatorsVisible();
      };

      const scheduleLabel = new St.Label({
        y_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
      });
      const updateLabel = () => {
        const text = item.shutdownText;
        scheduleLabel.text = text;
        scheduleLabel.visible = !!text;
        this._syncIndicatorsVisible();
      };

      this.add_child(icon);
      this.add_child(scheduleLabel);

      item.connect('notify::indicator-icon-name', () => updateIcon());
      item.connect('notify::shutdown-text', () => updateLabel());

      updateLabel();
      updateIcon();

      this.quickSettingsItems.push(item);
      this.connect('destroy', () => {
        proxyCancel.cancel();
        this._cancelPowerMenu();
        settings.disconnect(powerMenuHandlerId);
        this._powerMenuItem.destroy();
        this._powerMenuItem = null;
        infoFetcher.destroy();
        this._infoFetcher = null;
        this._textbox.destroy();
        this.quickSettingsItems.forEach(i => i.destroy());
        this.quickSettingsItems = [];
        this._shutdownTimerItem = null;
        if (this._sdtProxy !== null) {
          this._sdtProxy.destroy();
          this._sdtProxy = null;
        }
        this._settings = null;
      });
      item.connect('destroy', () => {
        // Mitigate already destroyed error when logging out
        // Does js/ui/layout.js:256 destroy quickSettingsItems?
        this.quickSettingsItems = [];
      });
    }

    async _initProxy(item, textbox, infoFetcher, cancellable) {
      const proxy = await proxyPromise(
        ShutdownTimerName,
        Gio.DBus.session,
        'org.gnome.Shell',
        ShutdownTimerObjectPath,
        cancellable
      );
      if (cancellable?.is_cancelled()) return;
      [item, this._powerMenuItem].forEach(i => {
        i.connect('shutdown', (__, shutdown, action) => {
          logDebug(
            '[menu-item] [shutdown-signal] shutdown: ',
            shutdown,
            'action:',
            action
          );
          proxy
            .ScheduleShutdownAsync(shutdown, action)
            .catch(err => console.error('[shutdown]', err));
        });
        i.connect('wake', (__, wake) => {
          proxy
            .ScheduleWakeAsync(wake)
            .catch(err => console.error('[wake]', err));
        });
      });

      const signalIds = [
        proxy.connectSignal('OnMessage', (__, ___, [msg]) => {
          textbox.showTextbox(msg);
        }),
        proxy.connectSignal('OnStateChange', (__, ___, [state]) => {
          logDebug('[menu-item] [OnStateChange-signal] state:', state);
          this._state = state;
          this._syncShutdownInfo();
        }),
        proxy.connectSignal('OnExternalChange', () => {
          infoFetcher.refresh();
        }),
      ];
      proxy.destroy = function () {
        signalIds.forEach(signalId => this.disconnectSignal(signalId));
      };

      this._sdtProxy = proxy;
      [this._state] = await this._sdtProxy.GetStateAsync();
      if (cancellable?.is_cancelled()) return;
      logDebug('[sdt-proxy] state', this._state);
      this._syncShutdownInfo();
      infoFetcher.refresh();
    }

    _syncShutdownInfo() {
      const item = this._shutdownTimerItem;
      if (this._state === 'action') {
        if (SessionModeAware.foregroundActive()) Main.overview.hide();
        this._textbox.hideAll();
      }
      item.info = {
        internalShutdown: getShutdownScheduleFromSettings(this._settings),
        externalShutdown: item.info.externalShutdown.copy({
          ...this._infoFetcher.shutdownInfo,
        }),
        externalWake: item.info.externalWake.copy({
          ...this._infoFetcher.wakeInfo,
        }),
        state: this._state,
      };
      item.updateShutdownInfo();
      this._powerMenuItem.update(item.info);
    }

    // Hide the tile while the timer is shown in the power menu
    _syncPowerMenu() {
      const item = this._shutdownTimerItem;
      const powerMenuItem = this._powerMenuItem;
      if (item) {
        item.visible = !(powerMenuItem.attached && powerMenuItem.enabled);
      }
    }
  }
);
