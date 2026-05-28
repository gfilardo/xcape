# xcape

[![CI](https://github.com/gfilardo/xcape/actions/workflows/ci.yml/badge.svg)](https://github.com/gfilardo/xcape/actions/workflows/ci.yml)

File transfer via QR codes — no network, no cloud, no cables.

You need two devices: a **sender** and a **receiver**.

**Sender** — pick one:
- **CLI**: run `npx github:gfilardo/xcape <file>` — displays QR codes directly in the terminal. No install needed.
- **Web**: run the web app locally (see [Setup](#setup)) or use the hosted version at [gfilardo.github.io/xcape](https://gfilardo.github.io/xcape).

**Receiver** — a browser with camera access:
- Use the hosted version at [gfilardo.github.io/xcape](https://gfilardo.github.io/xcape), or
- Run the web app locally (see [Setup](#setup)).

The receiver scans the QR codes with its camera and reassembles the file automatically. When the last chunk arrives, the file downloads.

## How it works

1. The sender splits the file into raw binary chunks and encodes each one as a QR code.
2. QR codes cycle automatically at a configurable speed (0.3 s – 3 s per frame).
3. The receiver scans each QR code with its camera and tracks which chunks it has.
4. Once all chunks are collected the file is reassembled in the browser and offered for download.

No data leaves the local network. No server sees the file contents — the server only serves the static page.

## Wire format

Each QR code carries a compact binary packet using QR byte mode directly — no base64, no JSON:

```
[1 byte]  version (currently 1)
[2 bytes] chunk index (uint16 big-endian)
[2 bytes] total chunks (uint16 big-endian)
[1 byte]  filename length in bytes (non-zero only on chunk 0)
[N bytes] filename, UTF-8 (chunk 0 only)
[rest]    raw file bytes
```

The fixed header is 6 bytes. The filename (up to 255 bytes, covering the max length on all major filesystems) is only transmitted once on chunk 0. All other chunks carry just the 6-byte header followed by file data.

Compared to a JSON+base64 approach, this cuts per-chunk overhead from ~39% down to ~1%.


## CLI

xcape includes a command-line sender. The quickest way to run it:

```sh
npx github:gfilardo/xcape <file>
```

Or clone the repo:

```sh
npm install
node cli.js <file>
```

To use it as a global `xcape` command from anywhere on your machine:

```sh
npm link
xcape <file>
```

To unlink: `npm unlink -g xcape`.

Options:

```
-d, --density <level>   low|medium|high|ultra|max  (default: low)
-s, --speed <ms>        Cycle interval in ms        (default: 1000)
    --scroll            Print QR codes sequentially instead of replacing
-h, --help              Show help
```

Controls while running: `+`/`-` adjust speed, `l`/`→` and `h`/`←` navigate chunks, `p` pause, `q` quit.

## Requirements

- Node.js 18+

## Setup

```sh
npm install
npm run build   # bundle src/ → index.html
npm start
```

The server starts on `https://0.0.0.0:8443`. On first run it generates a self-signed TLS certificate in `.certs/` (camera access requires HTTPS).

The terminal prints the LAN address and a QR code you can scan to open xcape directly on your phone:

```
xcape running at:

  https://localhost:8443
  https://192.168.1.42:8443  ← open this on your phone

  Browser will warn about the self-signed cert — click Advanced → Proceed.

  Scan to open on your phone:

  [QR code]
```

For development with live rebuild:

```sh
npm run dev
```

## Usage

**Sender** (laptop / tablet)
1. Open `https://<your-ip>:8443` and accept the cert warning.
2. Switch to the **Send** tab.
3. Drop a file onto the drop zone (or click to browse).
4. xcape starts cycling QR codes. Adjust speed and density as needed.
5. Click the progress bar to jump to any chunk.

**Receiver** (phone / second device)
1. Open the same URL and switch to the **Receive** tab.
2. Tap **Start Camera** and point it at the sender's screen.
3. Green dots fill in as chunks arrive. When all dots are green, tap **Download file**.

## Density

The density selector controls chunk size and QR error-correction level:

| Setting | Chunk size | Error correction |
|---|---|---|
| Low | 200 B | M |
| Med | 500 B | M |
| High | 900 B | L |

Lower density = smaller, more reliable QR codes. Higher density = fewer codes, faster transfer, but harder to scan at a distance or in poor light.

## DTMF pacing

xcape can pace the transfer using audio instead of a fixed timer, keeping sender and receiver in lockstep even at long distances or with difficult lighting.

**How it works:** when both devices have DTMF enabled, the receiver plays two simultaneous tones (1400 Hz + 2800 Hz, ~100 ms) after each successfully scanned chunk. The sender listens via microphone and only advances to the next QR code when it hears that pair — no tone, no advance.

If the sender misses a tone, the receiver re-emits it (at most once per 400 ms) as long as the sender stays on the same chunk, so a missed beep causes a brief pause rather than a stall.

**To enable:**
- **Sender**: toggle **DTMF** in the top bar. Auto-advance and the speed slider are disabled.
- **Receiver**: toggle **DTMF** in the receive panel. The microphone on the sender and the speaker on the receiver must be audible to each other.

The two-tone detection (both frequencies must be simultaneously above the noise floor by ≥ 18 dB, sustained for ≥ 3 consecutive frames) makes it resilient to typical room noise.

## Limitations

- Practical for files up to ~200 KB. Larger files mean many more QR codes and transfer times that quickly become impractical.
- Terminal density is practically limited to low or medium — higher densities produce QR codes too wide, as each cell is represented by a character.
- Self signed certificate. The self-signed certificate warning only applies when running the web sender and receiver locally. The hosted version at [gfilardo.github.io/xcape](https://gfilardo.github.io/xcape) and the CLI sender have no cert requirement.

## Configuration

| Environment variable | Default | Description |
|---|---|---|
| `PORT` | `8443` | HTTPS port |

To use your own certificate, place `cert.pem` and `key.pem` in `.certs/` before starting the server.

## Project structure

```
xcape/
├── src/
│   ├── index.html   # App shell
│   ├── main.js      # Send + receive logic (bundled by esbuild)
│   └── style.css    # Styles
├── scripts/
│   ├── build.js     # Production bundle → index.html
│   └── dev.js       # Watch mode
├── server.js        # HTTPS static server + cert generation + LAN QR helper
├── index.html       # Built output (committed)
└── .certs/          # Auto-generated self-signed certificate (git-ignored)
```
