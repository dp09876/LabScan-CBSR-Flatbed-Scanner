# LabScan

LabScan is a prototype flatbed plate scanner app for reading 2D barcodes from well plates, previewing scan results, exporting CSV/JSON files, and optionally saving exports to a Solid Pod.

## Status

This project is still in trial/prototype mode. It includes an explicit demo scanner path so the app can be showcased without scanner hardware. Demo output is sample data and should not be treated as lab scan data.

## Download (Windows)

If you just want to run LabScan on Windows without installing Python or Node.js, download the latest packaged build from the [Releases page](https://github.com/dp09876/LabScan-CBSR-Flatbed-Scanner/releases):

1. Download `LabScan-<version>-windows.zip` from the latest release.
2. Extract it anywhere.
3. Run `LabScan.exe` inside the extracted `LabScan` folder — it launches a local Flask server and opens the app at `http://127.0.0.1:5000`.

This build is Windows-only (it uses WIA/TWAIN for scanner access, bundled via PyInstaller). macOS and Linux users should build/run from source below — SANE-based scanner support already works from source on those platforms; a packaged native build for them isn't available yet.

## Build from source (developers, and macOS/Linux users)

See "Backend Setup" and "Frontend Setup" below. macOS/Linux users should follow the SANE setup notes under "Supported Platform" first.

## Supported Platform

- Windows is the primary packaging target and uses WIA/TWAIN scanner APIs (no extra setup beyond `pip install -r requirements.txt`).
- Linux and macOS are supported for real scanner capture through [SANE](http://www.sane-project.org/) (`sane-backends`). Install the system package for your OS, then confirm your scanner is detected before launching LabScan:
  - Linux: `sudo apt install sane-utils` (or your distro's equivalent), then `scanimage -L`
  - macOS: `brew install sane-backends`, then `scanimage -L`
  - If `scanimage -L` doesn't list your scanner, it isn't supported by an installed SANE backend yet — check the [SANE supported devices list](http://www.sane-project.org/sane-supported-devices.html) or try `sane-airscan` for network/AirScan-capable scanners.
- The React frontend can run anywhere Vite supports.

## Requirements

- Node.js and npm
- Python 3.14+
- A flatbed scanner supported by WIA/TWAIN (Windows) or SANE (Linux/macOS) for real scans
- Optional: a Solid Pod account for cloud export

## Backend Setup

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python app.py
```

The backend runs on `http://127.0.0.1:5000` by default.

## Frontend Setup

```powershell
cd frontend
npm ci
npm run dev
```

For a production frontend build:

```powershell
cd frontend
npm run build
```

## Environment Variables

Copy `.env.example` to your local environment file and adjust values as needed.

- `VITE_API_BASE_URL`: frontend API target, default `http://127.0.0.1:5000`
- `LABSCAN_DPI_LIST`: comma-separated scan DPIs to try before decoding.
  When unset, scanner profiles choose the DPI: EPSON V39 uses `300`; other
  scanners use `300`. Use `300,400` or `300,400,600` for a slower but broader
  scanner test.

## Barcode Decoding

LabScan uses the free `pylibdmtx` Data Matrix decoder.

## Solid Pod Export

Solid upload is handled in the frontend through Inrupt browser authentication. The backend Solid upload placeholder route has been removed so there is one clear upload path.

## Packaging Notes

Do not include generated or local-only files in release ZIPs:

- `frontend/node_modules/`
- `frontend/dist/`
- `backend/__pycache__/`
- `*.pyc`
- `*.log`
- `.env`
- `.agents/`

Recommended packaging direction for the current stage:

- Windows first
- Flask backend packaged with PyInstaller
- pywebview or Electron/Tauri wrapper for a desktop shell

## License

LabScan is licensed under the [GNU General Public License v2.0](./LICENSE). This project depends on `pytwain` (GPLv2) for Windows TWAIN scanner support, so the project as a whole is GPLv2-licensed.

## Troubleshooting

- If no scanner is detected, LabScan will offer a demo scanner for presentations and testing.
- If real scans fail, check scanner drivers, WIA/TWAIN availability (Windows), `scanimage -L` output (Linux/macOS), backend logs, and whether the scanner is already in use.
- If Solid login or upload fails, verify the Solid issuer URL and that the target Pod folder is writable.
