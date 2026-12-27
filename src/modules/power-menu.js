// SPDX-FileCopyrightText: 2026 Melih Cimen
// SPDX-License-Identifier: GPL-3.0-or-later

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import { TimerControls, destroySection } from './timer-controls.js';

/**
 * Shutdown timer controls in the system (power) menu,
 * used instead of the quick settings tile.
 *
 * Shows the same controls as the quick settings menu. The scheduled shutdown
 * and wake are shown in the subtitle of the power menu header.
 *
 * Signals: `shutdown` (shutdown, action), `wake` (wake), `open-preferences`
 */
export class PowerMenuItem extends PopupMenu.PopupMenuSection {
  constructor({ settings }) {
    super();
    this._settings = settings;
    this._info = null;
    this.attached = false;
    this._menu = null;
    this._separator = null;
    this._menuHandlerId = 0;
    this._settingsHandlerIds = [];
    this._headerSubtitle = null;
    this._savedSubtitle = null;

    this.controls = new TimerControls({ settings });
    this.controls.connect('shutdown', (__, shutdown, action) =>
      this.emit('shutdown', shutdown, action)
    );
    this.controls.connect('wake', (__, wake) => this.emit('wake', wake));
    this.controls.connect('open-preferences', () => {
      Main.panel.closeQuickSettings();
      this.emit('open-preferences');
    });
    this.controls.connect('header-changed', () => this._updateHeader());
    this.addMenuItem(this.controls);

    this._tickHandlerId = setInterval(() => {
      if (this._info && this.enabled) this.update(this._info);
    }, 1000);

    // The power menu may be destroyed first (when logging out)
    this._actorDestroyed = false;
    this.actor.connect('destroy', () => {
      this._actorDestroyed = true;
      this._disconnect();
    });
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
    // The subtitle of the "Power Off" header, see `QuickToggleMenu.setHeader`
    this._headerSubtitle = menu._headerSubtitle ?? null;
    if (this._headerSubtitle) {
      const { text, visible } = this._headerSubtitle;
      this._savedSubtitle = { text, visible };
    }
    this._settingsHandlerIds = [
      'show-power-menu-value',
      'power-menu-position-value',
      'show-wake-items-value',
      'show-shutdown-mode-value',
      'show-shutdown-slider-value',
      'show-wake-slider-value',
      'shutdown-activate-on-slider-value',
      'show-shutdown-time-selection-value',
      'show-shutdown-toggle-value',
      'move-shutdown-toggle-next-to-slider-value',
    ].map(key =>
      this._settings.connect(`changed::${key}`, () => this._place())
    );
    // Visible items may change while the menu is closed
    this._menuHandlerId = menu.connect('open-state-changed', (__, open) => {
      if (open) this._place();
    });
    this._place();
  }

  /**
   * Show the scheduled shutdown and wake.
   *
   * @param {object} info the schedule info of `ShutdownTimerIndicator`
   */
  update(info) {
    this._info = info;
    this.controls.update(info);
    this._updateHeader();
  }

  // Show the timer state in the header subtitle, as in the quick settings
  _updateHeader() {
    const label = this._headerSubtitle;
    if (!label || !this._info || this._actorDestroyed) return;
    if (this.enabled) {
      const text = this.controls.headerSubtitle(this._info);
      label.set({ text, visible: !!text });
    } else {
      this._restoreHeader();
    }
  }

  _restoreHeader() {
    if (this._headerSubtitle && this._savedSubtitle)
      this._headerSubtitle.set(this._savedSubtitle);
  }

  // A separator line is needed for more than one line, or below "Log Out"
  get _needsSeparator() {
    if (!this.enabled) return false;
    if (this._settings.get_string('power-menu-position-value') === 'bottom')
      return true;
    const lines = this.controls
      ._getMenuItems()
      .filter(
        i => i.visible && !(i instanceof PopupMenu.PopupSeparatorMenuItem)
      );
    return lines.length > 1;
  }

  // Move the timer and its separator line to the chosen position
  _place() {
    this.actor.visible = this.enabled;
    this._updateHeader();

    const needsSeparator = this._needsSeparator;
    if (needsSeparator && !this._separator) {
      const separator = new PopupMenu.PopupSeparatorMenuItem();
      separator.connect('destroy', () => {
        if (this._separator === separator) this._separator = null;
      });
      this._separator = separator;
      this._menu.addMenuItem(separator);
    } else if (!needsSeparator && this._separator) {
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

  _disconnect() {
    clearInterval(this._tickHandlerId);
    this._settingsHandlerIds.forEach(id => this._settings.disconnect(id));
    this._settingsHandlerIds = [];
    if (this._menuHandlerId) {
      this._menu.disconnect(this._menuHandlerId);
      this._menuHandlerId = 0;
    }
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._disconnect();
    if (!this._actorDestroyed) this._restoreHeader();
    this._separator?.destroy();
    this.controls.destroy();
    destroySection(this, () => super.destroy());
  }
}

/**
 * Add the power menu item to the system (power) menu.
 *
 * Quick settings may not be set up yet when the extension is enabled,
 * so this waits for the system menu for up to 10 seconds.
 *
 * @param {PowerMenuItem} powerMenuItem the item to add
 * @param {Function} onAttached called after the item was added
 * @returns {Function} cancels the wait if it is still running
 */
export function addToPowerMenu(powerMenuItem, onAttached) {
  const attach = () => {
    const menu =
      Main.panel.statusArea.quickSettings?._system?._systemItem?.menu;
    if (!menu) return false;
    powerMenuItem.attach(menu);
    onAttached();
    return true;
  };
  if (attach()) return () => {};

  let tries = 0;
  const intervalId = setInterval(() => {
    if (attach() || ++tries >= 100) clearInterval(intervalId);
  }, 100);
  return () => clearInterval(intervalId);
}
