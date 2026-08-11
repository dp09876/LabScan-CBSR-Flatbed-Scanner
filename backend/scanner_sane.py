"""SANE-backed scanner discovery/capture for Linux and macOS.

Drives the `scanimage` CLI from `sane-backends` (not the `python-sane` C
extension) so this module has no compiled dependency: it just no-ops if
`scanimage` isn't installed, the same way the WIA/TWAIN paths in app.py
no-op on non-Windows.
"""

import os
import platform
import re
import shutil
import subprocess
import tempfile


SANE_PREFIX = 'SANE'

DEVICE_LIST_PATTERN = re.compile(r"device [`'](?P<id>[^'`]+)['`] is a (?P<model>.+)")
GEOMETRY_MAX_PATTERN_TEMPLATE = r'{flag}\s+[-\d.]+\.\.(?P<max>[-\d.]+)mm'


def _run_scanimage(args, timeout):
    return subprocess.run(
        ['scanimage'] + args,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def is_scanimage_available():
    return shutil.which('scanimage') is not None


def install_hint():
    """Platform-specific instructions for installing the `scanimage` CLI."""
    system = platform.system()
    if system == 'Darwin':
        return 'Install it with `brew install sane-backends`, then verify with `scanimage -L`.'
    if system == 'Linux':
        return 'Install it with `sudo apt install sane-utils` (or your distro\'s equivalent), then verify with `scanimage -L`.'
    return 'Install `sane-backends` for your OS, then verify with `scanimage -L`.'


def list_sane_scanners():
    if not is_scanimage_available():
        print('[DEBUG] SANE scanner discovery unavailable: scanimage not found on PATH')
        return []

    try:
        result = _run_scanimage(['-L'], timeout=15)
    except (FileNotFoundError, OSError, subprocess.TimeoutExpired) as exc:
        print(f'[DEBUG] SANE scanner discovery unavailable: {exc}')
        return []

    if result.returncode != 0:
        print(f'[DEBUG] SANE scanner discovery failed: {result.stderr.strip()}')
        return []

    scanners = []
    for line in result.stdout.splitlines():
        match = DEVICE_LIST_PATTERN.search(line.strip())
        if not match:
            continue
        device_id = match.group('id').strip()
        model = match.group('model').strip()
        label = f'{device_id} ({model})' if model else device_id
        scanners.append(f'{SANE_PREFIX}: {label}')

    return scanners


def _extract_device_id(scanner_name):
    _driver, _, remainder = str(scanner_name or '').partition(': ')
    remainder = remainder.strip()
    device_id, _, _ = remainder.partition(' (')
    return device_id.strip() or remainder


def _get_max_geometry(device_id):
    """Best-effort: parse `scanimage --help -d <id>` for -x/-y max extents (mm)."""
    try:
        result = _run_scanimage(['--help', '-d', device_id], timeout=15)
    except (FileNotFoundError, OSError, subprocess.TimeoutExpired) as exc:
        print(f'[DEBUG] SANE geometry probe unavailable: {exc}')
        return None, None

    if result.returncode != 0:
        print(f'[DEBUG] SANE geometry probe failed: {result.stderr.strip()}')
        return None, None

    def find_max(flag):
        pattern = re.compile(GEOMETRY_MAX_PATTERN_TEMPLATE.format(flag=flag))
        match = pattern.search(result.stdout)
        try:
            return float(match.group('max')) if match else None
        except ValueError:
            return None

    return find_max('-x'), find_max('-y')


def capture_image_sane(scanner_name, dpi=300):
    device_id = _extract_device_id(scanner_name)
    if not device_id:
        raise Exception(f'SANE scanner not found: {scanner_name}')

    output_path = os.path.join(
        tempfile.gettempdir(), f'labscan_plate_sane_{dpi}dpi.png')
    if os.path.exists(output_path):
        os.remove(output_path)

    args = [
        '--device-name', device_id,
        '--format=png',
        '--mode', 'Gray',
        '--resolution', str(dpi),
        '--output-file', output_path,
    ]

    # Best-effort full-bed frame: use the driver's max extent when we can
    # parse it, otherwise fall back to whatever the driver defaults to.
    max_x, max_y = _get_max_geometry(device_id)
    args += ['-l', '0', '-t', '0']
    if max_x:
        args += ['-x', str(max_x)]
    if max_y:
        args += ['-y', str(max_y)]

    try:
        result = _run_scanimage(args, timeout=180)
    except FileNotFoundError as exc:
        raise Exception(f'scanimage not available: {exc}')
    except subprocess.TimeoutExpired as exc:
        raise Exception(f'SANE capture timed out: {exc}')

    if result.returncode != 0:
        raise Exception(
            f'SANE capture failed for {device_id}: {result.stderr.strip()}')

    if os.path.exists(output_path):
        return output_path
    raise Exception('SANE image file was not saved correctly')
