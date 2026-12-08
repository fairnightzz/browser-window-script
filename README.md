# browser-window-script

Opens several browser windows on the same web page, each one going out through its own
[Oxylabs](https://oxylabs.io) proxy IP.

You use every window yourself. The script never clicks, types or sends anything to the page: it only opens the
windows, connects each one through its own proxy, and shows how much proxy data each window is using.

## What you need

- **Node.js 18 or newer**: get the LTS version from <https://nodejs.org>.
- **Google Chrome** (on Windows, Microsoft Edge also works).
- **An Oxylabs proxy plan** with at least one IP per window. With ISP proxies each port is a fixed IP, and on the
  standard plan you pay per IP, not per GB.
- Your **proxy user** login from the Oxylabs dashboard (your proxy product > Users). This is not the email
  and password you use to sign in to the Oxylabs website.

## Run it

- **Windows:** double-click `start-windows.bat`.
- **Mac:** double-click `start-mac.command`. The first time, macOS may block it: right-click it > Open > Open.
- **Any system:** `node open-windows.mjs`

The first time, it asks for:

1. Your Oxylabs proxy username and password. The password is hidden while you type it, and the `user-` /
   `customer-` prefix is added for you.
2. The proxy type: ISP, Dedicated ISP, Datacenter or Residential.
3. How many windows to open.
4. The link to open in every window.
5. Whether to link the windows for [openbox](openbox), which copies your mouse and keyboard from window 1 into
   the others (no by default). If you say yes, it prints the command that starts openbox once the windows are open.
6. Whether to save all this for next time (yes by default).

Next time it offers the saved login, and the saved window count and link as defaults, so you can just press Enter.

Before it opens anything, it checks every proxy and prints the IP each window will use. Then the windows open,
tiled across your screen. To close every window, press **Enter** in the terminal (or Ctrl-C).

Every 10 seconds the terminal shows how much each window is using:

```
[1m10s]
  window 1   142.111.54.22       63.4 KiB/s   used 6.1 MB
  window 2   142.111.55.23        0.5 KiB/s   used 1.8 MB
```

When you close the windows it prints a report of the proxy data each window used, split by site. This is the
amount Oxylabs counts. The same report is saved to `last-session.json` (see below).

### Options

```
node open-windows.mjs --url example.com --windows 3     skip those two questions
node open-windows.mjs --type residential                isp | dedicated-isp | datacenter | residential
node open-windows.mjs --first-port 8003                 start at a different IP in your proxy list
node open-windows.mjs --allow-only site.com,cdn.com     strict mode, see below
node open-windows.mjs --openbox                         link the windows for openbox without asking, see below
node open-windows.mjs --reset                           type a different login
node open-windows.mjs --forget                          delete the saved login and settings
node open-windows.mjs --help                            everything else
```

### Mirroring one window into the others: `--openbox`

The openbox tool, in the [`openbox`](openbox) folder, copies your mouse and keyboard from window 1 (top-left) into
every other window. Answer yes when it asks to link the windows (or pass `--openbox`), get each one ready, then in a second terminal run
`node openbox/openbox.mjs --attach` (or double-click `openbox/start-mac.command` or `openbox\start-windows.bat`).
Windows that are already open can be linked too, at `chrome://inspect/#remote-debugging` in each one; see
[openbox/README.md](openbox/README.md). This script itself still never sends input. `--openbox` only
gives each window a control port that just this computer can reach.

## Keeping proxy usage low

Through a proxy, every byte the browser loads counts against your plan, including things you never see:

- **The browser's own background downloads.** A new browser profile downloads about 130 MB of update
  components, Safe Browsing lists and optimisation models. These are always blocked.
- **Ads and trackers.** A built-in list of common ad and tracking networks is blocked by default.
  `--no-block` turns that off. The list isn't complete, so some ads may still load.

Each window also keeps its own browser profile, so pages and files it has seen before come from its cache.

Blocking happens on your computer, so blocked requests are never billed and never sent from your real IP.

### Strict mode: `--allow-only`

When you know which sites a page needs, list them and everything else is blocked. This uses the least data.
For example, for arras.io:

```
node open-windows.mjs --url arras.io/#na --allow-only arras.io,uvwx.xyz,challenges.cloudflare.com,fonts.googleapis.com,fonts.gstatic.com
```

The end-of-session report shows which sites a page actually used, which helps you build the list. The list is
saved with your settings; `--allow-only ""` clears it.

### What it costs in practice

Measured with two arras.io windows on ISP proxies:

| | Proxy data |
|---|---|
| First launch of a window | about 2 MB (the page and its 1.7 MB game client) |
| Later launches | about 0.1 MB (cached) |
| Each Cloudflare "Verify you are human" check | about 1-2 MB |
| Playing | about 3 MB per minute per window |

## Good to know

- **Use one IP per window.** Some sites (arras.io, for example) disconnect the older of two connections that
  come from the same IP. The script warns you when two windows end up with the same IP.
- **Residential proxies** get one sticky session per window, so each window keeps its IP for the whole visit.
  This mode is untested.
- **Only https pages work** through the proxy; plain http requests are refused. Nearly every site is https.
- **Saved data** is in a folder named `.browser-window-script` in your home folder:
  - `config.json`: the saved login and settings, stored unencrypted
  - `profiles/`: one browser profile per window
  - `last-session.json`: the data report from the last session

  Delete that folder to remove everything. Logins saved by the earlier arras-only version
  (in `.arras-proxy-launcher`) are picked up automatically.

## Troubleshooting

| What you see | What to check |
|---|---|
| `407 Unauthorized` / "Oxylabs rejected the username or password" | Copy the username and password from the dashboard's Users page rather than retyping them. Check that the plan is active and the proxy type is right. Run with `--reset` to type them again. |
| Only some windows open | Your plan has fewer IPs than the number of windows you asked for. |
| A page is broken or missing parts | It may need a site that is blocked. Try `--no-block`, or add the site to `--allow-only`. |
| A window keeps disconnecting | Two windows may share an IP, or that IP may be flagged by the site. Try other ports with `--first-port`. |
| "Could not find Google Chrome or Microsoft Edge" | Install Chrome, or pass the browser's path with `--browser "C:\path\to\chrome.exe"`. |

## Status on Windows

The script uses only cross-platform Node.js features. Opening windows has been confirmed on Windows; the rest has
been tested on macOS. On the next Windows run, check in this order:

1. The questions work, and the password stays hidden.
2. The windows tile correctly across the screen. If not, pass `--screen 1920x1080` with your screen size.
3. The status lines appear every 10 seconds, and each window shows a different IP.
4. Pressing Enter closes every window and prints the report. No `chrome.exe` or `msedge.exe` started by the
   script is left in Task Manager.
5. The report in `%USERPROFILE%\.browser-window-script\last-session.json` matches the change in your
   Oxylabs usage.
