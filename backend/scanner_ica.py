"""ICA-backed scanner discovery/capture for macOS via the `scanline` CLI.

Some consumer scanners (notably several Epson Perfection models, including
the V39/V39 II) have no reliable open-source SANE backend on macOS — Epson's
own supported driver for them is an ICA (ImageCaptureCore) driver, the same
framework behind the built-in Image Capture app. `scanimage`/`scanner_sane`
cannot see or drive these devices on macOS at all.

`scanline` (https://github.com/klep/scanline, MIT) is a maintained
command-line tool built directly on ImageCaptureCore, so it can reach
scanners that only expose an ICA driver. It has no Homebrew formula; install
the prebuilt binary from a release/the build/ directory of that repo and
make sure it's on PATH (see backend/README.md).

Flag names below were verified against scanline's source (not guessed):
libscanline/ScanConfiguration.m for the flag table, libscanline/
ScannerBrowser.swift for the `-list` output format (`"* <name>"` lines),
and libscanline/ScanlineOutputProcessor.swift for how output filenames are
built. That output path can be nested under tag/year subdirectories we don't
try to predict — capture_image_ica() instead points `-dir` at a fresh temp
directory and picks the newest image file written under it. Re-verify
against scanline's current source if capture starts failing after a
scanline upgrade.
"""

import glob
import os
import re
import shutil
import subprocess
import tempfile


ICA_PREFIX = 'ICA'

DEVICE_LIST_PATTERN = re.compile(r'^\*\s+(?P<name>.+)$')
IMAGE_EXTENSIONS = ('.png', '.tif', '.tiff', '.jpg', '.jpeg')

# scanline's `-list` browses for devices for `-browseSecs` (default 10s)
# before printing results and exiting.
LIST_TIMEOUT = 20
CAPTURE_TIMEOUT = 180


def _run_scanline(args, timeout):
    return subprocess.run(
        ['scanline'] + args,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def is_scanline_available():
    return shutil.which('scanline') is not None


def list_ica_scanners():
    if not is_scanline_available():
        print('[DEBUG] ICA scanner discovery unavailable: scanline not found on PATH')
        return []

    try:
        result = _run_scanline(['-list'], timeout=LIST_TIMEOUT)
    except (OSError, subprocess.TimeoutExpired) as exc:
        print(f'[DEBUG] ICA scanner discovery unavailable: {exc}')
        return []

    scanners = []
    for line in result.stdout.splitlines():
        match = DEVICE_LIST_PATTERN.match(line.strip())
        if match:
            scanners.append(f"{ICA_PREFIX}: {match.group('name').strip()}")
    return scanners


def capture_image_ica(scanner_name, dpi=300):
    if not is_scanline_available():
        raise Exception(
            'scanline not available (install from https://github.com/klep/scanline)')

    output_dir = tempfile.mkdtemp(prefix='labscan_ica_')
    base_name = f'labscan_plate_ica_{dpi}dpi'

    args = [
        '-scanner', scanner_name,
        '-flatbed',
        '-mono',
        '-resolution', str(dpi),
        '-dir', output_dir,
        '-name', base_name,
        '-png',
    ]

    try:
        result = _run_scanline(args, timeout=CAPTURE_TIMEOUT)
    except FileNotFoundError as exc:
        raise Exception(f'scanline not available: {exc}')
    except subprocess.TimeoutExpired as exc:
        raise Exception(f'ICA capture timed out: {exc}')

    if result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip()
        raise Exception(f'ICA capture failed for {scanner_name}: {detail}')

    # Don't assume the exact path scanline built (it can nest under a
    # tag/year subdirectory) — discover whatever image file it produced.
    candidates = [
        path for path in glob.glob(os.path.join(output_dir, '**', '*'), recursive=True)
        if os.path.isfile(path) and path.lower().endswith(IMAGE_EXTENSIONS)
    ]
    if not candidates:
        raise Exception('ICA capture did not produce an image file')

    candidates.sort(key=os.path.getmtime, reverse=True)
    return candidates[0]
