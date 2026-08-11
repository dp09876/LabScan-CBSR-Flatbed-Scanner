# LabScan backend

Flask backend that discovers flatbed scanners and drives a scan. The OS is
detected once at startup (`CURRENT_OS` in `app.py`), and only the driver(s)
that exist on that OS are ever attempted:

| OS | Driver(s) tried, in order | Backed by |
|---|---|---|
| Windows | WIA, then TWAIN | `pywin32`, `pytwain` (installed automatically on Windows only, see `requirements.txt`) |
| macOS | ICA, then SANE | `scanline` CLI (ImageCaptureCore), then the `scanimage` CLI from `sane-backends` — both system tools, not pip-installable |
| Linux | SANE | the `scanimage` CLI from `sane-backends` (system package, not pip-installable) |

If no scanner is found, `GET /api/scanners` falls back to a `Demo Scanner`
and, on macOS/Linux, includes a `warning` field in the JSON response naming
the specific missing driver and how to install it.

## Setup

```bash
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
```

### macOS

```bash
brew install sane-backends   # provides the `scanimage` CLI (SANE path)
brew install libdmtx         # native library required by pylibdmtx (barcode decoding)
```

**Most Epson consumer scanners (including the Perfection V39 / V39 II) have
no usable SANE backend on macOS.** Epson's officially supported macOS driver
for these is an ICA driver — the same framework behind the built-in Image
Capture app — not SANE. For the backend to drive these scanners, install
[`scanline`](https://github.com/klep/scanline) (MIT, no Homebrew formula —
download the prebuilt binary from the repo's `build/` directory or a
release, `chmod +x`, and put it on `PATH`, e.g. `/usr/local/bin`):

```bash
scanline -list   # should print "* <scanner name>" for each ICA-visible scanner
```

If `scanline -list` sees the scanner but the app doesn't, or a scan
fails, check the app's console log — the exact `scanline` command and its
stderr are logged, and `scanner_ica.py` documents which source files its
flags were verified against so a broken flag can be diffed against a
`scanline` update.

For scanners that do have a real SANE backend on macOS, verify with:

```bash
scanimage -L
```

If both come back empty, the issue is the scanner/driver, not the app —
confirm it's powered on and connected, then check
[sane-project.org/sane-mfgs.html](http://sane-project.org/sane-mfgs.html)
for SANE support, or the manufacturer's site for an ICA driver.

### Linux

```bash
sudo apt install sane-utils libsane-dev libdmtx0a   # Debian/Ubuntu; use your distro's equivalents
scanimage -L
```

**Epson Perfection V39 II specifically:** the older `iscan`/`epkowa`
backend does **not** support this model — it needs Epson's proprietary
`epsonscan2` package plus a firmware file. Download the bundle for your
distro from
[support.epson.net/linux/en/epsonscan2.php](https://support.epson.net/linux/en/epsonscan2.php)
and follow [this community install
guide](https://github.com/daniel-tameling/HowToEpsonV39IILinux) written
specifically for the V39 II. Once `epsonscan2` is installed and registered
with SANE, `scanimage -L` should list it and the existing SANE capture path
in `scanner_sane.py` handles the rest — no app code changes needed.

### Windows

No extra system packages needed — `pywin32` and `pytwain` are installed
automatically via `requirements.txt`. TWAIN/WIA driver software for the
scanner must still be installed separately by the scanner manufacturer
(this is where Epson's official Windows installer already handles the V39
II — Windows is not affected by the macOS/Linux gaps above).

## Adding support for a new scanner driver

Compatibility with a new scanner is almost always a matter of installing the
right system driver (see the OS sections above) — **not** app code changes,
because discovery/capture are keyed on driver ecosystem (WIA/TWAIN/ICA/SANE),
not scanner model. New app code is only needed when a scanner ships with
none of those four standard interfaces — e.g. a proprietary vendor SDK with
no WIA/TWAIN/ICA/SANE support at all. `scanner_sane.py` and `scanner_ica.py`
are the reference implementations for that case; follow the same shape:

1. **Create `scanner_<name>.py`** with two functions matching the existing
   modules' signatures:
   - `list_<name>_scanners()` — returns a list of `'<PREFIX>: <device name>'`
     strings (see `SANE_PREFIX`/`ICA_PREFIX` for the pattern). Return `[]`
     on any failure — never raise, discovery must degrade gracefully.
   - `capture_image_<name>(device_name, dpi=300)` — runs the capture and
     returns the path to the saved image file, or raises with a message
     specific enough to debug from the console log alone.
   - Also add an `is_<name>_available()` helper (see `is_scanimage_available`
     / `is_scanline_available`) so discovery can report *why* nothing was
     found, not just that nothing was found.
   - **Verify every CLI flag/API call against the real tool's source or
     docs before writing it — never guess.** A wrong flag fails silently in
     a way that's hard to distinguish from "no scanner" until someone tests
     on the actual OS/hardware.

2. **Wire it into `app.py`** at the two places every existing driver
   appears:
   - The OS-gated block in `get_scanners()` (search for `is_macos()` /
     `is_linux()` / `is_windows()`) — add the new driver's discovery call
     under whichever `is_<os>()` branch it belongs to, and extend the
     `warning` logic so a missing driver names itself specifically.
   - The matching branch in `capture_image()` — both the driver-prefix
     dispatch (`if driver == '<PREFIX>' and device_name and is_<os>():`)
     and the no-prefix fallback further down.

3. **If the new scanner needs non-default scan settings** (DPI, etc.), add
   a matcher to `SCANNER_PROFILES` in `scanner_profiles.py` — it matches on
   the normalized scanner name string regardless of driver prefix, so one
   profile entry covers the scanner on every OS at once (see the existing
   `EPSON V39` entry).

4. **Document the system-side install** in this README under the relevant
   OS section — the driver ecosystem it plugs into, install command, and a
   way to verify the scanner is visible *before* blaming the app (mirroring
   `scanimage -L` / `scanline -list` above).

5. Ask whoever has the hardware to test discovery (`GET /api/scanners`) and
   a real capture before calling it done — none of this is verifiable from
   a machine that doesn't have the scanner or the OS attached.

## Run

```bash
python app.py
```
