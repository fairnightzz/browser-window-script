# openbox

Mirrors your mouse and keyboard from one Chrome window into several others. You play in the first window
(the top-left one), and every other window does the same thing at the same moment.

Each event is sent straight to one particular tab through Chrome's built-in DevTools connection. Nothing goes
through macOS or Windows input, so nothing lands on whatever app happens to be in front, the other windows
don't need to be focused, and macOS asks for no Accessibility permission.

Only use it where the site allows one person to run several windows at once.

## What you need

- **Node.js 18 or newer**: get the LTS version from <https://nodejs.org>.
- **Google Chrome** (Microsoft Edge or Chromium also work).

Nothing else to install.

## Run it

### With browser-window-script (one proxy IP per window)

1. Open the windows with browser-window-script as usual (double-click its `start-mac.command` /
   `start-windows.bat`, or `node open-windows.mjs` in the main folder of this repo) and answer **yes** when it
   asks "Link the windows for openbox". It remembers the answer, and `--openbox` skips the question. When the
   windows are open it prints the command for step 3.

2. Get each window ready the way you normally would, including any "Verify you are human" checks.
3. Start mirroring, in a second terminal, in this `openbox` folder:

   ```
   node openbox.mjs --attach
   ```

   Or double-click `start-mac.command` (Mac) or `start-windows.bat` (Windows), which do the same.

Quitting openbox leaves the windows open. Close them from browser-window-script as usual.

### Windows that are already open

If the windows were opened without linking, for example because you're already in a game, you can link them
without closing them. This needs Chrome 144 or newer.

1. In each window, open a new tab (Cmd+T, or Ctrl+T on Windows), go to `chrome://inspect/#remote-debugging` and
   tick **Allow remote debugging for this browser instance**. You can close that tab again; if you leave it
   open, openbox uses the web page anyway.
2. Run `node openbox.mjs --attach`, or double-click the start file.
3. Each window then asks whether to allow the connection. Click **Allow** in each one. openbox lists the windows
   that are waiting, and gives up on a window after 2 minutes.

Chrome's documentation says each window shows "Chrome is being controlled by automated test software" while openbox
is connected. The tick stays on for that window's profile, so those windows start linked next time too. Chrome
asks you to Allow every time openbox connects. To turn it off, untick it on the same page.

### On its own

```
node openbox.mjs --windows 3 --url example.com
```

This opens 3 windows tiled across the screen, each with its own browser profile in `~/.openbox`, and starts
mirroring. Quitting openbox closes these windows.

## Using it

- **Play in window 1**, the top-left one. openbox brings it to the front when it starts.
- **Pause:** type `p` and press Enter in the terminal. While paused, nothing is mirrored, so you can click
  around in each window by itself (for example to type a different name in each). `p` + Enter again resumes.
- **Quit:** type `q` and press Enter, or press Ctrl-C.

Any key or mouse button the other windows think is held down is released when you pause, when you quit, and when
window 1 loses focus. Nothing stays stuck "on".

### What is mirrored

Inside the page of window 1: mouse moves, clicks, double-clicks, right-clicks, drags, the scroll wheel, and
keys, including typing into text boxes.

Not mirrored:

- The address bar, tabs, menus and anything else outside the page. To go somewhere in every window, do it in
  each one (or pause, then do it).
- Frames from another site inside the page, such as a Cloudflare "Verify you are human" box. Do those in each
  window yourself.
- New tabs: openbox follows the tab each window had open when it started.

### Window sizes

A click lands at the same spot relative to each window's size. If window 2 is half as wide, a click in the middle
of window 1 lands in the middle of window 2. For aiming in games, keep all windows the same size. Both ways of
opening them already do that.

## Good to know

- **Control port:** with `--openbox`, or when openbox opens the windows itself, each window listens on a port
  that only this computer can reach. While those windows are open, any program on this computer could use it to
  control them. They use their own browser profiles, never your normal Chrome profile. Windows linked at
  `chrome://inspect/#remote-debugging` instead ask you to Allow each connection.
- **Keeping up:** the other windows run at full speed even when they're behind other windows. A move in window 1
  reaches the others in about 1-3 ms (measured with 3 windows).
- **Debug output:** set `OPENBOX_DEBUG=1` to log any event a window took more than 50 ms to handle.

## Troubleshooting

| What you see | What to check |
|---|---|
| `Need at least two linked windows` / `not linked for openbox` | Link the open windows at `chrome://inspect/#remote-debugging` (see "Windows that are already open"), or open them again and answer yes to "Link the windows for openbox". |
| `Chrome is asking: click "Allow" in that window` | Chrome's permission prompt is waiting in that window. Click Allow there. |
| `"Allow" was not clicked` / `the connection was not allowed` | Run openbox again and click Allow in that window. |
| `window N  not open` | That window was closed, or this is left over from an earlier session. Open the windows again. |
| The other windows don't react | Check the terminal for `Paused`. Make sure you're using window 1 and clicking inside the page, not the address bar. |
| Clicks land in the wrong place in one window | That window is a different size or zoom level. Make them match (Cmd/Ctrl + 0 resets zoom). |
| `Could not find Google Chrome` | Install Chrome, or pass its path with `--browser "C:\path\to\chrome.exe"`. |

## Testing

`test/e2e.mjs` opens real Chrome windows on a local test page, sends input into window 1 and checks what every
other window's page received: moves, clicks, typing, double- and right-clicks, wheel, drag, pause, keys let go
when focus is lost or on quit, page reloads, different window sizes, and a page that swallows every event.

```
node --experimental-websocket test/e2e.mjs             # headless
node --experimental-websocket test/e2e.mjs --headful   # visible windows (they open on screen briefly)
```

To test together with browser-window-script without using paid proxy data, start `node test/fake-proxy.mjs 18001`,
open the windows with `OXYLABS_USER=x OXYLABS_PASS=x node open-windows.mjs --openbox --proxy-host 127.0.0.1
--first-port 18001 --windows 3 --url http://127.0.0.1:18080/ --data-dir /tmp/bws`, then run
`node --experimental-websocket test/e2e.mjs --attach /tmp/bws/profiles --port 18080 --headful`. That launcher still
checks each window's IP once at ip.oxylabs.io, through the stand-in proxy.

Headless Chrome stops confirming mouse moves and wheel events after a Shift key press, so the headless run
types capitals without pressing Shift itself. The visible run does press it.

## Status on Windows

openbox uses only cross-platform Node.js features, but it has only been tested on macOS (Chrome 158). On the first
Windows run, check in this order:

1. `node openbox.mjs --windows 2 --url example.com` opens two windows, tiled side by side.
2. Moving the mouse and clicking in window 1 does the same in window 2, even though window 2 is not focused.
3. Typing in a text box in window 1 types the same text in window 2.
4. Holding a key and then pressing `p` + Enter in the terminal lets the key go in window 2.
5. `q` + Enter closes both windows, and no `chrome.exe` started by openbox is left in Task Manager.
6. With browser-window-script: `node open-windows.mjs --openbox`, then `openbox\start-windows.bat` connects to every window.
