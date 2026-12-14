# ADB Management Panel

A self-hosted web panel for managing many Android phones over ADB. Plug a phone in, press **Quick Connect**, unplug it, and manage it over Wi-Fi from your browser.

## Download

Get **ADB-Management-Panel.exe** from the [Releases](../../releases) page and double-click it. That's it.

- No Node.js, adb or scrcpy install needed. They are built in.
- Your browser opens at http://127.0.0.1:8420. Keep the console window open; close it to stop the panel.
- Settings, logs and uploaded APKs are kept in a `data` folder next to the exe.
- Windows may warn that the app is unrecognised because it is not code-signed. Click **More info → Run anyway**. The exe is built from this source by GitHub Actions; see the build log of each release.

On the phones: enable **Developer options → USB debugging**.

## Features

- **Quick connect**: USB phones switch to wireless ADB on port 5555 in one click, or automatically on plug-in.
- **Android 11+ pairing**: QR code or 6-digit code. Paired phones are moved to port 5555. QR pairing needs adb mDNS: Settings → Restart adb with mDNS.
- **Live view and control** through scrcpy in the browser: tap, swipe, keys, text. Fits any screen in portrait or landscape.
- **Mirror mode**: one phone's input repeats on any set of phones, scaled to each screen.
- **Screens grid**: live video or screenshots of every phone, every 1 second to 1 day, filter by tag.
- **Tags**, tag-based selection, and bulk actions on any selection.
- **Command presets**, **script runner** with live output per phone.
- **Scheduled jobs**: daily or every N minutes. Shell, preset, reboot, clear caches, install, setup.
- **File manager**: browse, download, upload to one or all selected phones.
- **App manager**: launch, stop, clear data, grant or revoke permissions, disable, uninstall.
- **APK library** that reads package and version, and **staged rollouts** by tag that halt on failures.
- **Health**: battery, temperature, CPU, RAM, storage, Wi-Fi signal, uptime, with 24 h charts per phone.
- **Connection history** and drop count per phone.
- **Alerts** to Discord, Slack, any webhook, and email: dropped, back online, overheat, low battery, low storage, app crash.
- **Watchdog** restarts watched apps that stop or hang, and saves a crash log.
- **Logcat** live viewer with filters, saved crash logs.
- **New phone setup** profile: screen timeout, stay awake, brightness, animations, extra commands, APKs.
- **Charge limit** for phones with a charging switch, usually rooted.
- **Audit log** of every action: who, from which IP, what, on which phones, and the result.

## Settings

Copy `config.example.json` to `config.json` next to the exe, or next to `server.js` when running from source:

```json
{
  "port": 8420,
  "host": "127.0.0.1",
  "token": "",
  "openBrowser": true
}
```

| Key | Env var | Use |
|---|---|---|
| `port` | `PORT` | Web port |
| `host` | `HOST` | `0.0.0.0` to reach the panel from other PCs |
| `token` | `TOKEN` | **Required when exposed.** Open the panel once with `?token=…` and it is remembered |
| `adb` | `ADB` | Use a specific adb.exe |
| `tlsCert`, `tlsKey` | `TLS_CERT`, `TLS_KEY` | Serve HTTPS |
| `dataDir` | `DATA_DIR` | Where data is kept |
| `openBrowser` | `OPEN_BROWSER` | Open the browser on start |

If adb is already installed, the panel uses that one so it doesn't fight your existing adb server. Otherwise it uses the bundled copy.

Anyone who can reach the panel can run commands on every phone. Keep it on `127.0.0.1`, or set a token.

Email passwords are stored in plain text in `data/data.json`. Use an app password.

### Live video from another PC

Browsers only allow the video decoder on `localhost` or HTTPS. On the PC running the panel it just works. From another PC, create a certificate, for example with openssl from Git for Windows:

```
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=adb-panel" -keyout data/key.pem -out data/cert.pem
```

Set `tlsCert` and `tlsKey` to those files and accept the certificate warning once. Without HTTPS the live view falls back to screenshots.

## Run from source

Needs Node.js 18+, adb on PATH, and optionally scrcpy for live video.

```
node server.js
```

or double-click `start.bat`.

## Build the exe

Needs Node.js 22+.

```
npm ci
node build/build.js --tools <folder with adb.exe, AdbWinApi.dll, AdbWinUsbApi.dll, scrcpy-server> --scrcpy-version 3.1
```

GitHub Actions does this on every push. Pushing a tag like `v1.0.1` publishes a release.

## Notes

`adb tcpip` mode resets when a phone reboots. Plug it in and quick connect again, or pair it with Wireless debugging.

## Licence

MIT, see [LICENSE](LICENSE).

The release exe bundles third-party software under its own licences, included in the release zip under `LICENSES/`:
- [Node.js](https://nodejs.org) (MIT and others)
- adb from [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools) (Apache 2.0 and others)
- scrcpy-server from [scrcpy](https://github.com/Genymobile/scrcpy) (Apache 2.0)
