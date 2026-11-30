# AI Usage Monitor

A small GNOME Shell extension that reads AI plan usage from
[`ai-usagebar`](https://github.com/akitaonrails/ai-usagebar) and shows it in the
top bar.

The panel holds a single icon; clicking it opens a native popup menu with the
usage breakdown per provider. No notifications, history or settings.

## Requirements

- GNOME Shell 50
- `ai-usagebar` installed and authenticated (in `PATH` or `~/.cargo/bin`)

## Install

```bash
mkdir -p ~/.local/share/gnome-shell/extensions
ln -sfn "$PWD" ~/.local/share/gnome-shell/extensions/ai-usage-monitor@rafaelqsantos.github.com
gnome-extensions enable ai-usage-monitor@rafaelqsantos.github.com
```

On Wayland, log out and back in the first time. GNOME Shell caches the
extension module, so after editing `extension.js` or `stylesheet.css` you need
a shell restart to see the change: log out and back in (Wayland), or press
`Alt+F2`, type `r` and Enter (X11). `disable`/`enable` only toggles the
extension; it does not reload changed code.

For faster iteration, run a nested development shell in a terminal:

```bash
dbus-run-session -- gnome-shell --devkit
```

> Do not run `gnome-extensions install` while the extension directory is a
> symlink: it can remove the link target. Install once by logging in with the
> symlink in place.

## Behavior

- Polls `ai-usagebar usage --json` every 5 minutes, plus a **Refresh** item in
  the menu.
- The icon is neutral until a metric reaches `high` (amber) or `critical` (red),
  using the `severity` field from ai-usagebar.
- If the data is stale or a refresh fails, the last valid values are kept and
  marked **Stale**; it never shows a false 0%.
- Providers come from `overview_vendors` in the JSON, so new providers appear
  automatically.
- The panel icon is `icons/ai-usage-symbolic.svg`. It uses `currentColor`, so
  the severity colours in `stylesheet.css` apply to it. For a different icon,
  replace that file (or change `icon_name` in `extension.js` to a themed
  `*-symbolic` icon).

## Troubleshooting

```bash
journalctl -f -o cat /usr/bin/gnome-shell
```

Common causes: `ai-usagebar` not on the session `PATH` (the extension also
tries `~/.cargo/bin/ai-usagebar`), or ai-usagebar not authenticated.

## Uninstall

```bash
gnome-extensions disable ai-usage-monitor@rafaelqsantos.github.com
rm ~/.local/share/gnome-shell/extensions/ai-usage-monitor@rafaelqsantos.github.com
```
