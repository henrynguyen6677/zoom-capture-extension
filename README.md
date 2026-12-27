# Zoom Recording Downloader

Capture Zoom recording links from your active tab and save files locally.

## What this extension does
- Detects Zoom recording links from the active browser tab.
- Lets you capture link first, then start download when you choose.
- Saves the video to your `Downloads` folder. No other install is needed.
- Offers an optional desktop helper for faster downloads and big recordings.

## How to use
1. Open your Zoom recording page.
2. Start playback for a few seconds.
3. Click **Capture link**.
4. The same button changes to **Download**. Click it again.

You can close the panel while a recording downloads. Keep Chrome open until it finishes.

## Desktop helper
The helper is optional. Without it, Chrome downloads the video to a temporary private file, then copies it to `Downloads`. With it:

- the video is written straight to `Downloads`, so it needs about half the free disk space
- very fast connections can reach a higher speed; on ordinary connections the network sets the speed
- the file is saved only when the download is complete

To install it, open the panel, choose **Get the helper** and follow the steps. The panel notices by itself when the helper is ready.

Review source before install:
- extension source: https://github.com/henrynguyen6677/zoom-capture-extension
- helper source: https://github.com/henrynguyen6677/zoom-capture-extension/tree/master/native-host
- installer script: https://raw.githubusercontent.com/henrynguyen6677/zoom-capture-extension/master/install.sh

What to expect:
- no admin access needed
- local install only
- source code is public in this repository

## Why permissions are needed
- `tabs`: read active tab context when you capture from current page.
- `webRequest`: detect media requests related to Zoom recording playback.
- `downloads`: save the finished video and show it in its folder.
- `offscreen`: keep a download running while the panel is closed.
- `declarativeNetRequestWithHostAccess`: add the recording page's address and cookies to this extension's own download request, which Zoom requires. Other requests are not changed.
- `scripting`: inspect active tab for media elements when network capture alone is not enough.
- `cookies`: reuse your current browser session for recording links that require authentication.
- `nativeMessaging`: talk to the desktop helper for direct local saving.
- `<all_urls>` host access: needed because media links and supporting requests may come from different hosts during playback.

## Privacy and security
- Extension works between browser and your local device.
- Desktop helper runs locally and saves files locally.
- Some Zoom recording links require your current signed-in browser session to access file.
- Source code is public for review.

## Known limitations
- Some recording links expire quickly.
- If download fails, refresh recording page, capture again, then retry.
- When Zoom no longer accepts a link, the panel offers **Reload recording page**. Play the video again, then capture the new link.

## Install extension
1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select this repository folder.

## Security verification
SHA-256 of the v1.3.1 helper binaries, built with Go 1.24.3 (`make -C native-host release`):

- `zoom-native-host-darwin-amd64`: `aa99a4f9539370c3455684310dd98ff7797996d0efb2243a2dd95a7a6b8408d0`
- `zoom-native-host-darwin-arm64`: `2b4c3ece36c29ba4887ba399a29fb595be9fd6af2142c5403a973d4a8077ed69`
- `zoom-native-host-linux-amd64`: `251d548ff251533439f43e942185ca0d65ce3c5a3f384f6616d48c8717841af5`
- `zoom-native-host-linux-arm64`: `ac4547016ae94dd42f947329130d7d5700869047d492946e1d9a7c894f81adbb`
- `zoom-native-host-windows-amd64.exe`: `dc55498d6813c2e1ad7e0f2a241b4a34adfbb5e647b9ba15899b2c15cb0e3cad`
- `zoom-native-host-windows-arm64.exe`: `214415a3310665ada7ee59450c505b37acf967ef7bf001400016d0889b336908`

## Support
- Code and issues: https://github.com/henrynguyen6677/zoom-capture-extension
- Chat support: https://t.me/+OJRMPWOSwF9mZDU1
