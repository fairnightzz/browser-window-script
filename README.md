# browser-window-script

Opens several browser windows on [arras.io](https://arras.io), each one going out through its own
[Oxylabs](https://oxylabs.io) proxy IP, so you can play more than one tank on servers where arras allows it
(for example sandbox).

You play every window yourself. The script never clicks, types or sends anything to the game: it only opens the
windows, connects each one through its proxy, and shows how much proxy data each window is using.

## What you need

- **Node.js 18 or newer**: get the LTS version from <https://nodejs.org>.
- **Google Chrome** (on Windows, Microsoft Edge also works).
- **An Oxylabs proxy plan** with at least one IP per window. ISP proxies work well: each port is a fixed IP,
  and on the standard plan you pay per IP, not per GB.
- Your **proxy user** login from the Oxylabs dashboard (your proxy product > Users). This is not the email
  and password you use to sign in to the Oxylabs website.

## Run it

- **Windows:** double-click `start-windows.bat`.
- **Mac:** double-click `start-mac.command`. The first time, macOS may block it: right-click it > Open > Open.
- **Any system:** `node arras-launcher.mjs`

It asks for:

1. Your Oxylabs proxy username and password. The password is hidden while you type it.
   The `user-` / `customer-` prefix is added for you.
2. The proxy type: ISP, Dedicated ISP, Datacenter or Residential.
3. How many windows to open.
4. The arras server code: the part after `#` in the arras.io address (for `arras.io/#na`, type `na`).
5. Whether to save the login for next time.

Before it opens anything, it checks every proxy and prints the IP each window will use. Then the windows open,
tiled across your screen. In each one, press **Play** and click **Verify you are human**.

To close every window, press **Enter** in the terminal (or Ctrl-C).

Every 10 seconds the terminal shows each window's state:

```
[1m10s]
  window 1   142.111.54.22    playing        game data   95.2 KiB/s   used 6.1 MB
  window 2   142.111.55.23    menu/waiting   game data    0.0 KiB/s   used 1.8 MB
```

`playing` means the game server is streaming to that window (tens to hundreds of KiB/s). `menu/waiting` is the
menu or the "Connecting..." screen. When you close the windows, it prints the total proxy data each one used,
which is the amount Oxylabs counts.

### Options

```
node arras-launcher.mjs --windows 3 --server na      skip those two questions
node arras-launcher.mjs --type residential           isp | dedicated-isp | datacenter | residential
node arras-launcher.mjs --first-port 8003            start at a different IP in your proxy list
node arras-launcher.mjs --reset                      forget the saved login and ask again
node arras-launcher.mjs --help                       everything else
```

## How it keeps proxy usage low

A fresh browser profile downloads about 130 MB of its own data in the background (update components,
Safe Browsing lists, optimisation models), and arras.io loads ads from dozens of other sites. Through a proxy,
all of that counts against your plan.

Each window talks to a small relay inside the script. The relay only lets these through the proxy: arras.io,
the arras game servers, Cloudflare's human check, Google Fonts, and the Oxylabs IP check. Everything else is
refused on your computer, so it is never billed and never sent from your real IP. Each window also keeps its
own browser profile, so the 2 MB game client is downloaded once rather than on every launch.

| | Approximate proxy data |
|---|---|
| First launch | about 2 MB per window |
| Later launches | about 0.1 MB per window |
| Playing | about 6 MB per minute per window (roughly 350 MB an hour); the game server doesn't compress it |

## Good to know

- **Use one IP per window.** arras disconnects the older of two connections that come from the same IP.
  The script warns you if two windows end up with the same IP.
- **Residential proxies** get one sticky session per window, so each window keeps its IP for the whole game.
  This mode is untested.
- **Saved data** is in a folder named `.arras-proxy-launcher` in your home folder: `config.json` (the saved
  login, stored unencrypted, only if you chose to save it) and `profiles/` (one browser profile per window).
  Delete that folder to remove everything.

## Troubleshooting

| What you see | What to check |
|---|---|
| `407 Unauthorized` / "Oxylabs rejected the username or password" | Copy the username and password from the dashboard's Users page rather than retyping them. Check that the plan is active and the proxy type is right. Run with `--reset` to enter them again. |
| Only some windows open | Your plan has fewer IPs than the number of windows you asked for. |
| A window keeps saying "Disconnected" | Two windows share an IP, or that IP has been flagged. Try another port with `--first-port`. |
| "Could not find Google Chrome or Microsoft Edge" | Install Chrome, or pass the browser's path with `--browser "C:\path\to\chrome.exe"`. |

## Status on Windows

The script uses only cross-platform Node.js features, but so far it has only been run on macOS. On the first
Windows run, check in this order:

1. `start-windows.bat` finds Node and Chrome/Edge (or reports clearly which one is missing).
2. The questions work and the password stays hidden.
3. The windows tile correctly across the screen (if not, pass `--screen 1920x1080` with your screen size).
4. The status lines appear every 10 seconds and the IPs differ per window.
5. Pressing Enter closes every window, and no `chrome.exe` / `msedge.exe` started by the script is left in
   Task Manager.
