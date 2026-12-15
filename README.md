# Duo

Duo is a browser prototype for two people. It supports invite-only rooms, text, GIF attachments, voice notes, and a shared Spotify track link. Either person can update the shared link. Each person opens the track in Spotify.

## Run

Use Node.js 22. Extract the ZIP, open a terminal in the extracted folder, and run `node server.mjs`. Open http://localhost:4173 on the computer. To test without phones, join from a second browser profile or a private window.

For a trusted local-network test, both phones need to reach your computer on port 4173. Open its LAN address in both browsers. Use the exact same origin when sharing the invite. Voice recording on phones requires HTTPS. For use from separate networks, run the server behind an HTTPS reverse proxy or on a host that supplies HTTPS. Keep room codes private.

Rooms and recent messages are stored in SQLite. Rooms expire after 30 days without a write. The server can read messages. To preserve data across redeploys, put the database on a persistent volume and set `DUO_DB` to its absolute path. The default is `duo.sqlite` in the server directory. Leaving the room clears that browser's saved seat.

Android screen sharing, remote touch, Spotify login, and synchronized playback are outside this prototype.

## Android APK

The Android prototype bundles the Duo room interface and displays it at launch. It supports Android 8 or newer. Android handles GIF selection and microphone permission. Creating and joining rooms require a reachable server.

For two phones on different networks, put the Node server behind HTTPS. Install the same debug APK on both phones, enter the same HTTPS server address in Duo, and tap **Connect**. Create a room on one phone and use **Show invite code** to get the code for the other phone.

The included Render Blueprint can deploy the server. Put the extracted server files in a Git repository, authorize Render to access it, and select **New  Blueprint** in Render. After deployment, visit the service's `/healthz` URL to confirm it returns `{"ok":true}`. In both apps enter the base HTTPS address without `/healthz`. The free service uses temporary storage. For chat history across deploys, use a persistent disk and point `DUO_DB` to a file on that disk.

For a USB test on the development PC, start the Node server, connect a phone with USB debugging enabled, and use the SDK's adb:

```powershell
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
& $adb devices
& $adb install "C:\path\to\duo-debug.apk"
& $adb reverse tcp:4173 tcp:4173
```

In Duo, connect to `http://localhost:4173`. When using two attached devices, pass `-s SERIAL` before the adb subcommand for each phone.

Rebuild from PowerShell with `./android/build.ps1`. It uses Android Studio's Java runtime and the SDK tools directly. The script creates a local debug signing key under `android/build`.

## Browser update

Duo remembers the pairing on the same browser until site data is cleared or either person unpairs. Unpair removes the room and its server-side contents for both people. Use **Send file** to send any file up to 2 MiB. Received files download with their original name. Use **Spotify Jam invite** with a link copied from Spotify; playback is controlled in Spotify. Remote Jam participation requires Spotify Premium. The existing room history limits and storage requirements still apply.

## Web preview

The BFF web client adds reactions, inline photo and video attachments (2 MiB), and opt-in alerts while a background tab is running. Calls, screen sharing, pointer, closed-tab push, and durable cloud storage are pending.
