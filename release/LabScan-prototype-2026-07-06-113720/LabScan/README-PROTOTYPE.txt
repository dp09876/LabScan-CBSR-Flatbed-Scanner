LabScan Prototype Package

How to run:
1. Double-click LabScan.exe.
2. Open http://127.0.0.1:5000 in a browser.
3. Keep the LabScan console/process running while using the app.

What this package is:
- A portable Windows prototype build.
- The Python backend is bundled with PyInstaller.
- The built frontend is bundled under _internal/frontend/dist.

Notes:
- This is not a signed installer.
- Windows SmartScreen or antivirus may warn about the executable.
- Scanner functionality still depends on Windows scanner drivers and WIA/TWAIN availability on the target machine.
- If port 5000 is already in use, close the existing LabScan/Python backend before launching this executable.
