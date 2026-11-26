# SettleMint — Nearby Mesh & Cloud Expense Sharing

An offline-first, peer-to-peer group expense splitter and chat app built with **Indian Rupees (₹)**, **Google Nearby Connections (Quick Share mesh)**, **Wi-Fi mDNS sync**, **ZXing / Google Code Scanner QR setup**, official **Splitwise CSV Import/Export**, **1-Tap UPI Settlements** (`upi://pay`), and optional **Free Supabase Cloud Sync with Live 1-on-1 Chat**.

Works with **zero internet connection** over local Wi-Fi, hotspot, or Bluetooth/Wi-Fi Direct mesh — and seamlessly bridges to remote friends anywhere when optional **Supabase Cloud Sync** is enabled.

Available as:
1. 📱 **Standalone Native Android App (APK)**: Self-contained Android APK with Quick Share Nearby mesh, native SQLite + HLC ledger, Google Code Scanner QR, and live cloud sync.
2. 🌐 **Progressive Web App (PWA)**: Runs from Node.js across Android, iOS Safari, Windows, macOS, and Linux with HTTPS Root CA setup.
3. ☁️ **Optional Free Supabase Cloud Sync**: Local SQLite remains primary; optionally mirrors joined groups, expenses, group chats, 1-on-1 DMs, and live online status via Supabase REST + Realtime WebSockets.

---

## 🚀 Key Features

- ⚡ **Local-First Hybrid Mesh (Quick Share + Wi-Fi)**:
  - **Google Nearby Connections**: Discovers nearby phones via BLE and transfers updates offline over Wi-Fi Direct / hotspots (even with router AP/client isolation).
  - **Wi-Fi NSD / mDNS**: Auto-discovers devices on the same Wi-Fi subnet.
  - **Nearby-to-Cloud Bridge**: If Device A nearby has Cloud Sync enabled, nearby Local-Only devices (B & C) automatically sync through A to remote cloud members (D)!
- ☁️ **Optional Free Supabase Cloud Sync & Realtime**:
  - Incremental Hybrid Logical Clock (HLC) delta sync (`pull-then-push`) over HTTPS + instant Supabase Realtime WebSocket updates.
  - **1-on-1 Remote Chat & Live Presence**: See which cloud-connected friends have the app open (**`🟢 Online`** / **`⚪ Offline • Last seen ...`**) and chat directly 1-on-1 across any distance.
  - **Group Preview & Member Claiming**: Remote users joining by Group ID/link can preview the group before joining and tap **This is me** (`🔗`) to claim an offline placeholder member slot and preserve existing balances.
  - **1-Tap Cloud Config QR Sharing & Scanning**: Tap **`📱 QR`** on your connected Cloud card so friends scan **`📷 Scan Friend's Cloud QR Code`** (or **Join Group → Scan QR**) with zero typing!
- 📷 **High-Capacity QR Generator & Google Code Scanner**:
  - Group QR codes (`splitwise://join?...`) automatically include compact Cloud credentials when Cloud Sync is enabled, letting nearby or remote friends connect and join in one scan.
- 🇮🇳 **Indian Rupees (₹) & 1-Tap UPI**:
  - Native Indian number formatting (`₹1,50,000.00`), greedy debt simplification, and 1-tap `upi://pay` launch for GPay, PhonePe, and Paytm.
- ⚖️ **Flexible Expense Splits & Multi-Payer Support**: Split equally, assign exact shares (`₹`), record multi-payer contributions, edit/delete expenses with live HLC sync, search, and filter by category chips.
- 💬 **Group Chat & Direct P2P Messaging**:
  - Syncs offline over Nearby Mesh / Wi-Fi or live over Supabase Cloud, with per-device local **Clear Chat** (`🗑️`) that does not delete history for peers.
- 📥 **Official Splitwise CSV Import & Export**: Import `export.csv` (multiple payers, categories, unequal shares, dates) or export any group back to Splitwise CSV format.
- 🕒 **Conflict-Free Hybrid Logical Clocks (HLC)**: Deterministic ledger merging with zero central server requirement.

---

## 📱 1. Standalone Android App (APK)

### Option A: Automatic Build via GitHub Actions (Recommended)
1. Push changes to your GitHub repository (`main` or `master`):
   ```bash
   git add -A
   git commit -m "Update SettleMint"
   git push origin main
   ```
2. Open your repository on GitHub → **Actions** tab.
3. `.github/workflows/build-apk.yml` builds automatically (~2 minutes) and publishes the **`Splitwise-P2P-Release-APK`** artifact (plus the latest release APK if configured).
4. Download, unzip if needed, and install the `.apk` directly on your Android phones.

### Option B: Build Locally in Termux / Linux
If you have Gradle and JDK 17 installed locally:
```bash
pkg install openjdk-17 gradle
chmod +x build-apk-termux.sh
./build-apk-termux.sh
```
The signed release APK will be output to:
`android-app/app/build/outputs/apk/release/app-release.apk`

---

## ☁️ 2. Optional Free Supabase Cloud Sync Setup

Everything works 100% offline in Local Mode by default (**Top-right badge: `Nearby`**). Enable Cloud Sync whenever you want cross-network sync and remote 1-on-1 chat (**Top-right badge: `Hybrid`**):

1. Create a free project at **[supabase.com](https://supabase.com)**.
2. Open the Supabase **SQL Editor**, paste [`supabase_schema.sql`](supabase_schema.sql), and click **Run** (creates `groups`, `members`, `expenses`, `messages`, `cloud_presence`, RLS policies, and Realtime publications).
3. In **Project Settings → API / Data API**, copy your **Project URL** (`https://<project-ref>.supabase.co`) and **Anon / Publishable Key**.
4. In **SettleMint**, open **Menu → Cloud Sync → `☁️ Local + Supabase`**, paste both fields, and tap **Save & Connect**.
5. **Share with friends in 1 tap**:
   - Tap **`📱 QR`** on your Connected card to let another phone scan **`📷 Scan Friend's Cloud QR Code`**, **OR**
   - Tap **`🔗 Share Config`** to send a compact `splitwise://c?...` invite link.

---

## 🔄 3. Multi-Layer Sync Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                               SettleMint                                │
│                 (Local SQLite + HLC Conflict-Free Ledger)               │
└─────────────────────────────────────────────────────────────────────────┘
         │                           │                           │
 Layer 1: Nearby Mesh       Layer 2: Wi-Fi NSD       Layer 3: Supabase Cloud
 (Google Nearby / BLE)       (mDNS / Sockets)         (REST + Realtime WS)
         │                           │                           │
 • Offline BLE Discovery     • Subnet Auto-Discovery   • Remote Groups & DMs
 • Wi-Fi Direct / Hotspot    • Fast LAN Transfer       • Live Online Presence
 • Bypasses AP Isolation     • PWA + Android Interop   • 1-Tap Cloud QR Setup
```

---

## 📥 4. Splitwise CSV Import Guide

1. Export a group `.csv` from Splitwise (`export.csv`).
2. In **SettleMint**, tap **📥 Import CSV**:
   - Use **⚡ 1-Tap Import `downloads/export.csv`** if saved in Downloads / Termux `downloads/`, or
   - Choose any `.csv` file with the file picker.
3. All members, categories, dates, multi-payer records, and split shares are imported cleanly into a group.

---

## 🌐 5. Progressive Web App (PWA) Mode

If you want to run the Node.js host and connect from browsers on your LAN:

```bash
node index.js
```

Follow the printed URL (`https://<HOST-IP>:8443`) and install the Root CA (`http://<HOST-IP>:8080/ca.crt`) on Android Chrome or iOS Safari if you want HTTPS PWA installation.

---

## 📁 Project Structure

```
splitwise-p2p/
├── android-app/                          # Standalone Native Android Application
│   ├── app/
│   │   ├── build.gradle                  # AndroidX, Nearby Connections, Code Scanner, ZXing Core
│   │   └── src/main/
│   │       ├── AndroidManifest.xml       # Permissions (BLE, Wi-Fi, Camera, Internet)
│   │       ├── java/com/splitwise/p2p/
│   │       │   ├── MainActivity.java     # AndroidBridge, ZXing QR SVG, Scanner, Lifecycle
│   │       │   ├── SupabaseSyncService.java # Incremental HLC Cloud Sync & Live Presence
│   │       │   ├── NearbySyncService.java   # Google Nearby Connections (Quick Share mesh)
│   │       │   ├── P2pSyncService.java      # Wi-Fi NSD (mDNS) + Socket Mesh
│   │       │   ├── DatabaseHelper.java      # SQLite DB, Cloud Peers, CSV Import/Export
│   │       │   └── HlcClock.java            # Hybrid Logical Clock in Java
│   │       ├── res/values/strings.xml    # App launcher name (SettleMint)
│   │       └── assets/www/               # Bundled offline HTML/CSS/JS frontend (mirrors public/)
├── .github/workflows/
│   └── build-apk.yml                     # Automated GitHub Actions APK builder
├── build-apk-termux.sh                   # Local Termux APK build script
├── supabase_schema.sql                   # Postgres schema, RLS & Realtime setup for Supabase
├── src/                                  # Node.js backend modules
│   ├── db.js                             # SQLite schema initialization
│   ├── expenses.js                       # Splitting logic, balances, DMs, cloud peers, CSV
│   ├── webServer.js                      # REST API, WebSocket sync & Cloud endpoints
│   ├── supabaseSync.js                   # Node.js Supabase cloud bridge & presence sync
│   ├── mongoSync.js                      # Legacy MongoDB addon fallback
│   ├── cert.js                           # Automatic TLS Certificate & Local CA Manager
│   ├── discovery.js                      # mDNS LAN peer discovery
│   └── sync.js                           # P2P WebSocket sync protocol
├── public/                               # Web PWA frontend assets
│   ├── index.html                        # Responsive UI (Live Peers, Cloud Sync, Chat, Ledger)
│   ├── styles.css                        # Dark-mode emerald theme
│   ├── app.js                            # Unified native/web client application
│   ├── manifest.json                     # PWA manifest (SettleMint)
│   └── qrcode.js                         # Fallback JS QR code SVG generator
├── index.js                              # Node.js application entry point
└── package.json
```

---

## 📜 License
MIT
