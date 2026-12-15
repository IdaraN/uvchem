# UV-Chem Sensor Network: website

The website for the lab's UV gas-sensor picoammeters (firmware v10, LilyGO T-SIM7080G-S3).
It is a static site, so it runs on GitHub Pages for free. Nothing runs on a server of ours.

```
 instrument ──Wi-Fi──► EMQX Cloud (MQTT broker, TLS) ◄──secure WebSocket── this website (GitHub Pages)
     │                                                                          ▲
     └──────────── every 20 s ──► ThingSpeak (history) ───────────────────────────┘
```

| Piece | Where it lives | What it does |
|---|---|---|
| Website | GitHub Pages: `https://<you>.github.io/uvchem/` | Pages, scripts, the firmware files and `manifest.json` |
| Live link | EMQX Cloud, free Serverless plan | Passes live data, commands, Wi-Fi and update status between the website and the instruments. Its username and password are the website login. |
| History | ThingSpeak, free account | Stores a 20 s summary (mean, spread, min, max, range, Va, VREF, bias) |

The website itself holds no secrets. Every reading and every command goes through the broker, and
the broker accepts only the usernames you create. Anyone can open the page, but without a login it shows nothing.

## Folder

```
index.html            the page
config.js             broker address and ThingSpeak channel: edit once
assets/app.js         all the logic (cloud, Bluetooth, USB, charts)
assets/style.css      the look
assets/icon.svg
vendor/mqtt.min.js    MQTT.js 5 (MIT licence), so the site needs no CDN
firmware/manifest.json  the latest firmware version the instruments can install
firmware/*.bin        the firmware images
tools/release.py      publishes a new firmware build
```

## One-time setup (about 30 minutes)

### 1. The broker (EMQX Cloud Serverless, free)
HiveMQ's free Serverless plan closes on 31 Dec 2026 and no longer accepts new clusters, so this guide uses
EMQX Cloud. Its free tier gives 1 million session-minutes and 1 GB of traffic a month; the instrument
sends a state message only once a minute when nobody is watching, so the allowance is used mainly by live viewing
(roughly 5 MB per hour of the Live page).

1. Sign up at emqx.com, open the **EMQX Cloud console** and click **New Deployment**.
2. Choose **Serverless**, leave **Spend Limit** at 0 (free quota only), name it (e.g. `uvchem`) and click **Deploy**.
3. On the deployment's overview, copy the **Address**. Ports: **8883** (mqtts, the instruments) and **8084** (wss, path `/mqtt`, the website).
4. **Access Control → Authentication → Add**: one username/password for the instruments (e.g. `uvpico`, long random
   password) and one per person who will use the website (e.g. `jsmith`). The website login is one of these.
   To lock someone out, delete their entry.
5. If commands from the website do nothing, check **Access Control → Authorization** allows publish and subscribe on `uvchem/#`.
6. A deployment with no connections for 30 days is stopped; keep one instrument online or sign in occasionally.

Using HiveMQ Cloud Starter (paid) or another broker instead: put its address in `config.js`, set `wsPort` to its
secure-WebSocket port (HiveMQ: 8884) and keep `wsPath` "/mqtt". The firmware needs only the address (port 8883).

### 2. The website (GitHub Pages)
1. Create a GitHub repository named `uvchem`. Public is fine; see above.
2. Edit `config.js`: put the broker Address in `broker`, and the ThingSpeak channel ID in `thingspeak.channel`.
3. Edit `firmware/manifest.json`: replace `YOUR-GITHUB-NAME` in `base_url` and `url`.
4. Upload this whole folder to the repository root (drag and drop on github.com works), or:
   ```
   git init && git add . && git commit -m "UV-Chem website" && git branch -M main
   git remote add origin https://github.com/<you>/uvchem.git && git push -u origin main
   ```
5. In the repository: **Settings → Pages → Build and deployment → Deploy from a branch → main / (root) → Save.**
   After a minute the site is at `https://<you>.github.io/uvchem/`.

### 3. The instrument
Flash firmware v10 once over USB (see the firmware notes). Then, in the Serial Monitor, over Bluetooth or in the website's console when connected locally:
```
wifi add LabNet-5G|wifipassword
mqtt <broker address>|uvpico|the-instrument-password
ota url https://<you>.github.io/uvchem/firmware/manifest.json
tskey YOUR_THINGSPEAK_WRITE_KEY
```
All four are saved in the instrument's flash. Within a few seconds it appears under *Instruments* on the website.
You can also set the Wi-Fi and the broker from a phone: hold BOOT for 3 s, join `UV-Picoammeter-setup-XXXX`
(password `uvsensor`), and fill in the page that opens.

### 4. History (ThingSpeak)
Create a channel with fields 1–8 ticked. The instrument needs the **Write API Key** (`tskey`).
For the website, either make the channel public, or type its **Read API Key** under *History → History source*.
That key stays in your browser only. Do not put a read key in `config.js`, because that file is public.

## Cloud archive and curve matching (site 20261213b)
The Recordings page can read the private `uvchem-data` repository that the hourly GitHub Actions job fills (see that repository's SETUP.md). Open *Cloud archive (GitHub)*, enter the repository (`owner/uvchem-data`) and a **fine-grained, read-only** token for that one repository (Contents: Read). The token is kept in that browser only, never in this public site.

With it, every recording opens in any browser, even while the instrument is offline. **View** draws the recording with the UV LED switching marked and, under it, the curve-matching results for each exposure (τ, rate factor s against the reference, R², t₉₀, concentration if a formula is set). The fitted model is drawn dashed; the matched reference is dotted.

The reference curve is stored on the instrument: Control → Reference curve → choose a CSV of `seconds since UV on, value` → *Store on the instrument*.

## Dashboard, irradiance and location (site 20261213d, firmware 10.6.0)
- The dashboard shows resistance as the main number, a UV LED tile (orange while on; tap to switch), the measurement countdown with run and repeat details, controls (UV LED switch, LED current and bias sliders, auto-range), recent events, quick actions, the live chart, the instrument's location on a map, details, recent runs, and the latest recording.
- **Irradiance** next to the LED current is an estimate: the datasheet output (2 mW at 40 mA, 150° beam), scaled with current, on the LED's axis at the distance set on the Control page (UV LED → "LED to sensor"). Replace the 2 mW with a radiometer reading if you have one.
- **Location** comes from the board's GPS (active antenna on the GPS connector; firmware needs the XPowersLib library) or from a fixed position set on the Control page ("Use this device's location" fills it from the phone or laptop). The map is OpenStreetMap's embeddable map: no account or key.

## Releasing new firmware
1. In `config.h`, raise `FW_VERSION`, for example to `"10.0.1"`.
2. Arduino IDE: **Sketch → Export Compiled Binary.** Take `picoammeter_s3.ino.bin` from the build folder
   (not `.merged.bin`, not `.bootloader.bin`).
3. `python3 tools/release.py path/to/picoammeter_s3.ino.bin 10.0.1 "What changed"`
4. Commit and push. On the website: **Firmware → Check for update → Install update.**

The instrument downloads the image over HTTPS, checks its SHA-256 against the manifest, and writes it to
the spare app slot. It then restarts into the new version. The new firmware stays on trial until it has measured for 60 s and
reached the broker. If it crashes or never gets there, the instrument returns to the previous version by itself.
**Go back to previous version** does the same by hand.

## Without the internet
On the sign-in page, **Bluetooth** (Chrome or Edge, Android or desktop) and **USB cable** (Chrome or Edge, desktop)
connect straight to an instrument. You get live readings, control and the console. Wi-Fi lists and firmware updates
need the cloud link.

## Topics (for anyone writing their own tools)
Base: `uvchem/<device id>/`. The device id is `uvpico-` plus the last 6 hex digits of the MAC address.

| Topic | Direction | Content |
|---|---|---|
| `online` | device → | `1` / `0`, retained. `0` is the last will, so a crash or power cut shows as offline. |
| `state` | device → | JSON, retained, every 5 s and on every change |
| `data` | device → | `{"s":[[ms,pA,range],…]}`, about 2 per second, only while a viewer has pinged `live` in the last 60 s |
| `log` | device → | the same `# …` status lines as USB |
| `wifi` | device → | saved networks and scan results, retained |
| `ota` | device → | update status, retained |
| `cmd` | → device | any command text, exactly as typed over USB |
| `live` | → device | any payload; keeps the live stream on for 60 s |
