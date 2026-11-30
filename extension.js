import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async', 'communicate_utf8_finish');

const POLL_SECONDS = 300;
const COMMAND_TIMEOUT_SECONDS = 30;
const BAR_WIDTH = 120;
const SEVERITY_NAMES = ['low', 'mid', 'high', 'critical'];
const SEVERITY_RANK = {low: 0, mid: 1, high: 2, critical: 3};
const HAS_ORIENTATION = !!GObject.Object.find_property.call(St.BoxLayout, 'orientation');

function vbox(props = {}) {
    const box = new St.BoxLayout(props);
    if (HAS_ORIENTATION)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
    return box;
}

function rankOf(severity) {
    return SEVERITY_RANK[severity] ?? 0;
}

function severityName(rank) {
    return SEVERITY_NAMES[Math.max(0, Math.min(SEVERITY_NAMES.length - 1, rank))];
}

function isUnlimited(value) {
    return String(value ?? '').trim().toLowerCase() === 'unlimited';
}

export default class AiUsageMonitorExtension extends Extension {
    enable() {
        this._data = null;
        this._lastError = null;
        this._stale = false;
        this._dirty = false;
        this._running = false;
        this._pending = false;
        this._destroyed = false;
        this._cancellable = null;
        this._pollId = 0;

        this._indicator = new PanelMenu.Button(0.0, 'AI Usage', false);
        const iconFile = this.dir.get_child('icons').get_child('ai-usage-symbolic.svg');
        this._icon = new St.Icon({
            gicon: new Gio.FileIcon({file: iconFile}),
            fallback_icon_name: 'utilities-system-monitor-symbolic',
            style_class: 'system-status-icon aiu-icon-low',
        });
        this._indicator.add_child(this._icon);
        this._indicator.menu.connect('open-state-changed', (_menu, open) => {
            if (this._destroyed)
                return;
            if (!open && this._dirty) {
                this._dirty = false;
                this._rebuildMenu();
            }
        });

        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._rebuildMenu();
        this._refresh();
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_SECONDS, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    disable() {
        this._destroyed = true;
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        this._cancellable?.cancel();
        this._cancellable = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._icon = null;
        this._data = null;
        this._lastError = null;
    }

    async _refresh() {
        if (this._destroyed)
            return;
        if (this._running) {
            this._pending = true;
            return;
        }
        this._running = true;

        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        let timeoutId = 0;
        let timedOut = false;

        try {
            const binary = this._findBinary();
            if (!binary)
                throw new Error('ai-usagebar not found in PATH or ~/.cargo/bin');

            const proc = Gio.Subprocess.new(
                [binary, 'usage', '--json'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);

            timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, COMMAND_TIMEOUT_SECONDS * 1000, () => {
                timedOut = true;
                timeoutId = 0;
                proc.force_exit();
                return GLib.SOURCE_REMOVE;
            });

            const [stdout, stderr] = await proc.communicate_utf8_async(null, cancellable);

            if (this._destroyed || cancellable.is_cancelled())
                return;

            if (!proc.get_successful()) {
                const detail = String(stderr ?? '').trim();
                throw new Error(timedOut
                    ? 'ai-usagebar timed out'
                    : detail || `ai-usagebar exited with status ${proc.get_exit_status()}`);
            }

            const data = JSON.parse(stdout ?? '');
            if (!data || !Array.isArray(data.entries))
                throw new Error('Unexpected output from ai-usagebar');

            this._apply(data);
        } catch (error) {
            if (this._destroyed || cancellable.is_cancelled())
                return;
            const message = error && error.message ? error.message : String(error);
            console.warn(`[ai-usage-monitor] ${message}`);
            this._apply(null, message);
        } finally {
            if (timeoutId)
                GLib.source_remove(timeoutId);
            if (this._cancellable === cancellable)
                this._cancellable = null;
            this._running = false;
            if (this._pending && !this._destroyed) {
                this._pending = false;
                this._refresh();
            }
        }
    }

    _findBinary() {
        const inPath = GLib.find_program_in_path('ai-usagebar');
        if (inPath)
            return inPath;

        const fallback = GLib.build_filenamev([
            GLib.get_home_dir(),
            '.cargo',
            'bin',
            'ai-usagebar',
        ]);
        return GLib.file_test(fallback, GLib.FileTest.IS_EXECUTABLE) ? fallback : null;
    }

    _apply(data, error = null) {
        if (data) {
            this._data = data;
            this._lastError = null;
            this._stale = this._entries().some(entry => entry.stale);
        } else {
            this._lastError = error;
            this._stale = true;
        }

        this._updateIcon();

        if (this._indicator?.menu.isOpen)
            this._dirty = true;
        else
            this._rebuildMenu();
    }

    _entries() {
        const entries = Array.isArray(this._data?.entries) ? this._data.entries : [];
        const wanted = this._data?.overview_vendors;
        if (Array.isArray(wanted) && wanted.length > 0) {
            const filtered = entries.filter(entry => wanted.includes(entry.id));
            return filtered.length > 0 ? filtered : entries;
        }
        return entries;
    }

    _worstSeverity() {
        let worst = 0;
        for (const entry of this._entries()) {
            if (entry.error)
                continue;
            const rows = Array.isArray(entry.metrics) && entry.metrics.length > 0
                ? entry.metrics
                : (entry.sections || []).filter(section => section.type === 'metric');
            for (const row of rows)
                worst = Math.max(worst, rankOf(row.severity));
        }
        return severityName(worst);
    }

    _updateIcon() {
        if (!this._icon)
            return;
        let style = `system-status-icon aiu-icon-${this._data ? this._worstSeverity() : 'low'}`;
        if (this._stale)
            style += ' aiu-icon-stale';
        this._icon.style_class = style;
    }

    _updatedText() {
        if (!this._data)
            return this._lastError ? 'No data' : 'Loading…';

        let latest = 0;
        for (const entry of this._entries()) {
            const parsed = Date.parse(entry.fetched_at ?? '');
            if (!Number.isNaN(parsed) && parsed > latest)
                latest = parsed;
        }

        const dateTime = latest
            ? GLib.DateTime.new_from_unix_local(Math.floor(latest / 1000))
            : GLib.DateTime.new_now_local();
        return `Updated ${dateTime.format('%H:%M')}`;
    }

    _rebuildMenu() {
        if (!this._indicator)
            return;

        const menu = this._indicator.menu;
        menu.removeAll();
        menu.addMenuItem(this._headerItem());

        const entries = this._entries();
        if (!this._data) {
            menu.addMenuItem(this._plainItem(
                this._lastError ?? 'Loading…',
                this._lastError ? 'aiu-error' : 'aiu-empty'));
        } else {
            if (this._lastError) {
                menu.addMenuItem(this._plainItem(
                    `Refresh failed: ${this._lastError}`,
                    'aiu-error'));
            }
            if (entries.length === 0)
                menu.addMenuItem(this._plainItem('No providers enabled', 'aiu-empty'));
        }

        for (const entry of entries) {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            menu.addMenuItem(this._vendorItem(entry));
        }

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        const refresh = new PopupMenu.PopupMenuItem('Refresh');
        refresh.connect('activate', () => this._refresh());
        menu.addMenuItem(refresh);
    }

    _headerItem() {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const box = vbox({x_expand: true, style_class: 'aiu-header'});
        const row = new St.BoxLayout({x_expand: true});

        row.add_child(new St.Label({
            text: 'AI Usage',
            style_class: 'aiu-title',
            x_expand: true,
        }));

        let meta = this._updatedText();
        if (this._stale && this._data)
            meta += ' · Stale';
        row.add_child(new St.Label({text: meta, style_class: 'aiu-meta'}));

        box.add_child(row);
        item.add_child(box);
        return item;
    }

    _plainItem(text, styleClass) {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        item.add_child(new St.Label({
            text,
            style_class: styleClass,
            x_expand: true,
        }));
        return item;
    }

    _vendorItem(entry) {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const box = vbox({x_expand: true, style_class: 'aiu-vendor-box'});
        const nameRow = new St.BoxLayout({x_expand: true});

        nameRow.add_child(new St.Label({
            text: entry.display_name || entry.id || 'Unknown',
            style_class: 'aiu-vendor',
            x_expand: true,
        }));
        if (entry.stale)
            nameRow.add_child(new St.Label({text: 'Stale', style_class: 'aiu-stale'}));
        box.add_child(nameRow);

        if (entry.plan && entry.plan !== entry.display_name)
            box.add_child(new St.Label({text: entry.plan, style_class: 'aiu-meta'}));

        if (entry.error) {
            box.add_child(new St.Label({
                text: String(entry.error).slice(0, 180),
                style_class: 'aiu-error',
                x_expand: true,
            }));
        } else {
            const sections = Array.isArray(entry.sections) && entry.sections.length > 0
                ? entry.sections
                : (entry.metrics || []).map(metric => ({...metric, type: 'metric'}));
            for (const section of sections)
                this._addSection(box, section);
        }

        item.add_child(box);
        return item;
    }

    _addSection(box, section) {
        if (!section || section.type === 'spacer')
            return;

        if (section.type === 'metric') {
            this._addMetric(box, section);
            return;
        }

        if (section.type === 'text') {
            if (section.label && section.value)
                this._addTextRow(box, section.label, section.value);
            else if (section.label)
                box.add_child(new St.Label({text: section.label, style_class: 'aiu-section'}));
            else if (section.value)
                box.add_child(new St.Label({text: section.value, style_class: 'aiu-meta'}));
            return;
        }

        if (section.type === 'block') {
            if (section.label)
                box.add_child(new St.Label({text: section.label, style_class: 'aiu-section'}));
            for (const line of section.body || [])
                box.add_child(new St.Label({text: line, style_class: 'aiu-detail'}));
        }
    }

    _addMetric(box, metric) {
        const unlimited = isUnlimited(metric.value);
        const value = unlimited || metric.headline === 'value'
            ? metric.value
            : `${metric.percent ?? 0}%`;

        this._addTextRow(box, metric.label || '', value ?? '');

        if (!unlimited && metric.headline !== 'value' && typeof metric.percent === 'number')
            box.add_child(this._bar(metric.percent, metric.severity));

        if (metric.detail)
            box.add_child(new St.Label({text: metric.detail, style_class: 'aiu-detail'}));
    }

    _addTextRow(box, label, value) {
        const row = new St.BoxLayout({x_expand: true, style_class: 'aiu-row'});
        row.add_child(new St.Label({
            text: label,
            style_class: 'aiu-row-label',
            x_expand: true,
        }));
        row.add_child(new St.Label({text: value, style_class: 'aiu-row-value'}));
        box.add_child(row);
    }

    _bar(percent, severity) {
        const track = new St.BoxLayout({style_class: 'aiu-track'});
        track.set_width(BAR_WIDTH);
        track.set_height(4);

        const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
        const fill = new St.Widget({
            style_class: `aiu-fill aiu-fill-${severityName(rankOf(severity))}`,
        });
        fill.set_width(Math.round(BAR_WIDTH * clamped / 100));
        fill.set_height(4);

        track.add_child(fill);
        return track;
    }
}
