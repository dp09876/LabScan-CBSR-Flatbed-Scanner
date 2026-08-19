import time
import random
import threading
import os
import platform
import tempfile
import csv
import json
import re
import sys
import multiprocessing
from concurrent.futures import (
    Future, ThreadPoolExecutor, ProcessPoolExecutor, as_completed)
from io import StringIO
from datetime import datetime
from pathlib import Path

from flask import Flask, jsonify, request, send_from_directory, send_file
from flask_cors import CORS

from scanner_profiles import get_default_scan_dpis, normalize_scanner_name
import scanner_ica
import scanner_sane


def get_frontend_dist_dir():
    if getattr(sys, 'frozen', False):
        executable_dir = Path(sys.executable).resolve().parent
        candidates = [
            Path(getattr(sys, '_MEIPASS', executable_dir)) /
            'frontend' / 'dist',
            executable_dir / '_internal' / 'frontend' / 'dist',
            executable_dir / 'frontend' / 'dist',
        ]
    else:
        candidates = [Path(__file__).resolve().parents[1] /
                      'frontend' / 'dist']

    for candidate in candidates:
        if (candidate / 'index.html').exists():
            return candidate

    return candidates[0]


FRONTEND_DIST_DIR = get_frontend_dist_dir()

app = Flask(__name__, static_folder=None)
CORS(app)


# Detected once at process start, not re-checked per request: the OS a given
# machine is running on doesn't change while the app is up. This drives which
# scanner driver(s) are even attempted, so macOS/Linux never try (and fail)
# the Windows-only WIA/TWAIN paths, and Windows never shells out to `scanimage`.
CURRENT_OS = platform.system()  # 'Windows', 'Darwin' (macOS), or 'Linux'


def is_windows():
    return CURRENT_OS == 'Windows'


def is_macos():
    return CURRENT_OS == 'Darwin'


def is_linux():
    return CURRENT_OS == 'Linux'


print(f'[DEBUG] Detected OS: {CURRENT_OS}')


@app.route('/')
def home():
    if (FRONTEND_DIST_DIR / 'index.html').exists():
        return send_from_directory(FRONTEND_DIST_DIR, 'index.html')
    return jsonify({"app": "LabScan", "status": "running"})


@app.route('/api/scanners')
def get_scanners():
    scanners = []
    wia_scanners = []
    warning = None

    if is_windows():
        # Try WIA first because it can verify that the device is reachable
        # now. Windows can remember old devices, so every WIA entry is
        # connected before it is shown to the user.
        connected_device_names = get_connected_imaging_device_names()
        try:
            wia_scanners = get_connected_wia_scanners(connected_device_names)
            scanners.extend(sort_scanners_for_autodetect(wia_scanners))
        except Exception as exc:
            print(f'[DEBUG] WIA scanner discovery failed: {exc}')

        # Try TWAIN after WIA. TWAIN source lists often include installed
        # drivers for scanners that are not plugged in, so use PnP state to
        # filter them whenever Windows exposes enough information to do so.
        try:
            import twain
            sm = twain.SourceManager(0)
            twain_scanners = sm.GetSourceList()
            sm.destroy()
            if twain_scanners:
                twain_connected_names = connected_device_names or [
                    scanner_display_name(scanner) for scanner in wia_scanners
                ]
                scanners.extend(
                    f'TWAIN: {name}'
                    for name in twain_scanners
                    if is_twain_source_connected(name, twain_connected_names)
                )
        except Exception as exc:
            print(f'[DEBUG] TWAIN scanner discovery failed: {exc}')

    elif is_macos():
        # Try ICA first: some scanners (several Epson Perfection models,
        # including the V39/V39 II) have no usable SANE backend on macOS and
        # are only reachable through Apple's ImageCaptureCore framework via
        # the `scanline` CLI. Then also try SANE, which still covers
        # scanners with real macOS SANE backends (e.g. via Homebrew).
        try:
            scanners.extend(scanner_ica.list_ica_scanners())
        except Exception as exc:
            print(f'[DEBUG] ICA scanner discovery failed: {exc}')

        try:
            scanners.extend(scanner_sane.list_sane_scanners())
        except Exception as exc:
            print(f'[DEBUG] SANE scanner discovery failed: {exc}')

        if not scanners:
            missing = []
            if not scanner_ica.is_scanline_available():
                missing.append(
                    'scanline (for Epson and other ICA-only scanners) — see backend/README.md')
            if not scanner_sane.is_scanimage_available():
                missing.append(
                    'scanimage (from sane-backends) — ' + scanner_sane.install_hint())
            if missing:
                warning = 'No scanner driver found: missing ' + \
                    '; '.join(missing)

    elif is_linux():
        # SANE (via sane-backends' `scanimage` CLI) is the only driver on
        # Linux, so a missing `scanimage` is worth a specific warning rather
        # than a silent empty list. Some models (e.g. Epson V39 II) also
        # need Epson's proprietary epsonscan2 package on top of
        # sane-backends — see backend/README.md.
        try:
            scanners.extend(scanner_sane.list_sane_scanners())
        except Exception as exc:
            print(f'[DEBUG] SANE scanner discovery failed: {exc}')

        if not scanners and not scanner_sane.is_scanimage_available():
            warning = (
                'No scanner driver found: the `scanimage` CLI (from sane-backends) '
                'is not installed. ' + scanner_sane.install_hint()
            )

    else:
        print(f'[DEBUG] Unsupported OS for scanner discovery: {CURRENT_OS}')

    scanners = dedupe_scanners(scanners)

    if not scanners:
        scanners = ['Demo Scanner - No physical scanner detected']

    response = {'scanners': scanners}
    if warning:
        response['warning'] = warning
    return jsonify(response)


def normalize_device_name(name):
    return re.sub(r'[^a-z0-9]+', '', str(name or '').lower())


def device_names_match(source_name, connected_name):
    source = normalize_device_name(source_name)
    connected = normalize_device_name(connected_name)
    if not source or not connected:
        return False
    return source in connected or connected in source


def get_device_property(device_info, property_name):
    try:
        return str(device_info.Properties(property_name).Value or '')
    except Exception:
        return ''


def scanner_display_name(scanner):
    _driver, separator, name = str(scanner or '').partition(': ')
    return name if separator else str(scanner or '')


def scanner_autodetect_rank(scanner):
    name = scanner_display_name(scanner).lower()
    dedicated_flatbed_terms = ('canoscan', 'lide', 'perfection', 'flatbed')
    multifunction_terms = (
        'series', 'printer', 'mfp', 'officejet', 'deskjet', 'pixma'
    )

    if any(term in name for term in dedicated_flatbed_terms):
        device_type_rank = 0
    elif any(term in name for term in multifunction_terms):
        device_type_rank = 2
    else:
        device_type_rank = 1

    return (device_type_rank, name)


def sort_scanners_for_autodetect(scanners):
    return sorted(scanners, key=scanner_autodetect_rank)


def get_connected_imaging_device_names():
    names = []

    try:
        import win32com.client
        import pythoncom

        pythoncom.CoInitialize()
        try:
            wmi = win32com.client.GetObject('winmgmts:')
            query = (
                "SELECT Name, Caption, Description, ConfigManagerErrorCode, "
                "PNPClass, Status FROM Win32_PnPEntity "
                "WHERE PNPClass = 'Image' OR PNPClass = 'Camera'"
            )
            for device in wmi.ExecQuery(query):
                error_code = getattr(device, 'ConfigManagerErrorCode', None)
                status = str(getattr(device, 'Status', '') or '').upper()
                if error_code not in (None, 0) and status != 'OK':
                    continue
                for attr in ('Name', 'Caption', 'Description'):
                    value = str(getattr(device, attr, '') or '').strip()
                    if value:
                        names.append(value)
        finally:
            pythoncom.CoUninitialize()
    except Exception as exc:
        print(f'[DEBUG] PnP scanner discovery failed: {exc}')

    return names


def get_connected_wia_scanners(connected_device_names=None):
    scanners = []
    connected_device_names = connected_device_names or []

    import win32com.client
    import pythoncom

    pythoncom.CoInitialize()
    try:
        wia = win32com.client.Dispatch('WIA.DeviceManager')
        for device_info in wia.DeviceInfos:
            if device_info.Type != 1:
                continue

            name = get_device_property(device_info, 'Name')
            if connected_device_names and not any(
                    device_names_match(name, connected)
                    for connected in connected_device_names):
                print(f'[DEBUG] Skipping disconnected WIA scanner: {name}')
                continue

            try:
                device = device_info.Connect()
                if device.Items.Count < 1:
                    raise Exception('scanner has no scan items')
            except Exception as exc:
                print(
                    f'[DEBUG] Skipping unavailable WIA scanner {name}: {exc}')
                continue

            scanners.append(f'WIA: {name}')
    finally:
        pythoncom.CoUninitialize()

    return scanners


def is_twain_source_connected(source_name, connected_device_names):
    if not connected_device_names:
        return True

    connected = any(
        device_names_match(source_name, device_name)
        for device_name in connected_device_names
    )
    if not connected:
        print(f'[DEBUG] Skipping disconnected TWAIN scanner: {source_name}')
    return connected


def dedupe_scanners(scanners):
    seen = set()
    unique = []
    for scanner in scanners:
        key = normalize_device_name(scanner)
        if key in seen:
            continue
        seen.add(key)
        unique.append(scanner)
    return unique


scan_state = {
    'running': False,
    'progress': 0,
    'message': '',
    'results': [],
    'done': False,
    'demoMode': False,
    'glareDetected': False,
    'glareRegionCount': 0,
}

# Region-search tuning ported from dmscanlib (the prior tool this lab used,
# which read 96-well DataMatrix plates reliably for years). libdmtx defaults
# to a generic blind search; these tell it the barcode is expected to occupy
# roughly 20-30% of the crop's smallest dimension, which narrows the search
# instead of leaving libdmtx to guess. Source: dmscanlib's
# src/decoder/Decoder.cpp:192-198 and src/test/TestCommon.cpp:166-172.
DMSCANLIB_MIN_EDGE_FACTOR = 0.2
DMSCANLIB_MAX_EDGE_FACTOR = 0.3
DMSCANLIB_SCAN_GAP_FACTOR = 0.1
DMSCANLIB_SQUARE_DEVIATION = 15
DMSCANLIB_EDGE_THRESHOLD = 5
DMSCANLIB_CORRECTIONS = 10

DECODE_DMTX_TIMEOUT_MS = int(os.environ.get('LABSCAN_DMTX_TIMEOUT_MS', '80'))
# libdmtx's region search genuinely takes longer on a larger image -- a
# flat per-attempt timeout tuned for a normal ~80x80 crop can cut off a
# larger (e.g. upscaled) variant's search before it would ever succeed.
# Confirmed against a real well where the only variant that decoded was
# 176x176 and needed ~450ms to complete, well past the flat 80ms cutoff.
# Scale the per-attempt timeout by the candidate's pixel area relative to
# that baseline so small crops (the vast majority) keep their fast
# attempts, and only larger variants get proportionally more time.
DECODE_DMTX_TIMEOUT_BASELINE_SIDE = int(
    os.environ.get('LABSCAN_DMTX_TIMEOUT_BASELINE_SIDE', '80'))
DECODE_DMTX_TIMEOUT_MAX_MULTIPLIER = float(
    os.environ.get('LABSCAN_DMTX_TIMEOUT_MAX_MULTIPLIER', '6'))
DECODE_WELL_BUDGET_SECONDS = float(
    os.environ.get('LABSCAN_WELL_DECODE_BUDGET_SECONDS', '2.5'))
# zxing-cpp only runs once libdmtx has exhausted every variant for a well, so
# it never slows down wells that already decode successfully via libdmtx —
# it's a second-engine sweep over the wells that were already going to fail.
DECODE_ZXING_BUDGET_SECONDS = float(
    os.environ.get('LABSCAN_ZXING_DECODE_BUDGET_SECONDS', '1.5'))
DECODE_CROP_GROUP_BUDGET_SECONDS = float(
    os.environ.get('LABSCAN_CROP_GROUP_BUDGET_SECONDS', '8.0'))
DECODE_FAST_GRID_BUDGET_SECONDS = float(
    os.environ.get('LABSCAN_FAST_GRID_BUDGET_SECONDS', '0.6'))

# Wall-clock time is an unreliable unit of "how much searching actually
# happened" once multiple wells decode concurrently -- under real thread
# contention, the same number of elapsed seconds can buy a wildly
# different amount of actual CPU work depending on what the other workers
# are doing at that moment. Confirmed repeatedly this session: wells that
# decode in ~1-3s when run alone (no contention) were logged as failing
# after the full wall-clock budget elapsed in the live app, having
# completed only a handful of real attempts. Attempt-COUNT budgets don't
# have this problem -- N attempts is N attempts regardless of how much
# wall-clock time they took to run. These replace wall-clock time as the
# PRIMARY stopping condition; the *_BUDGET_SECONDS constants above are
# kept as safety-ceiling backstops (generous, rarely hit) rather than the
# main gate, purely to bound truly pathological worst cases.
DECODE_SLOW_PATH_MAX_ATTEMPTS = int(
    os.environ.get('LABSCAN_SLOW_PATH_MAX_ATTEMPTS', '40'))
DECODE_QUICK_PROBE_MAX_ATTEMPTS = int(
    os.environ.get('LABSCAN_QUICK_PROBE_MAX_ATTEMPTS', '12'))
DECODE_FAST_GRID_MAX_ATTEMPTS = int(
    os.environ.get('LABSCAN_FAST_GRID_MAX_ATTEMPTS', '20'))
DECODE_WELL_SAFETY_CEILING_SECONDS = float(
    os.environ.get('LABSCAN_WELL_SAFETY_CEILING_SECONDS', '6.0'))
DECODE_CROP_GROUP_SAFETY_CEILING_SECONDS = float(
    os.environ.get('LABSCAN_CROP_GROUP_SAFETY_CEILING_SECONDS', '45.0'))
DECODE_MAX_INPUT_SIDE = int(os.environ.get('LABSCAN_MAX_DECODE_SIDE', '420'))
DECODE_MIN_CROP_SIDE = int(os.environ.get('LABSCAN_MIN_CROP_SIDE', '18'))
DECODE_MAX_VARIANTS_PER_WELL = int(
    os.environ.get('LABSCAN_MAX_VARIANTS_PER_WELL', '48'))
DECODE_QUICK_PROBE_CROPS = int(os.environ.get(
    'LABSCAN_QUICK_PROBE_CROPS', '3'))
DECODE_QUICK_PROBE_BUDGET_SECONDS = float(os.environ.get(
    'LABSCAN_QUICK_PROBE_BUDGET_SECONDS', '0.40'))
DECODE_WORKER_DEFAULT_MAX = int(os.environ.get(
    'LABSCAN_DECODE_WORKER_DEFAULT_MAX', '8'))
DECODE_TIMING_ENABLED = os.environ.get(
    'LABSCAN_DEBUG_TIMING', '1').strip().lower() not in ('0', 'false', 'no')
DECODE_SLOW_LOG_SECONDS = float(
    os.environ.get('LABSCAN_SLOW_DECODE_LOG_SECONDS', '0.75'))
BARCODE_TEXT_PATTERN = os.environ.get(
    'LABSCAN_BARCODE_PATTERN', r'[A-Z]{4}\d{6}')
SCAN_DPI_LIST_DEFAULT = '300'
SCAN_QUALITY_SHARPNESS_WARNING = float(
    os.environ.get('LABSCAN_SHARPNESS_WARNING_THRESHOLD', '1800'))
ALLOW_DUPLICATE_BARCODES = os.environ.get(
    'LABSCAN_ALLOW_DUPLICATE_BARCODES', ''
).strip().lower() in ('1', 'true', 'yes')
CALIBRATION_DIR = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), 'calibration')
GLARE_DETECTION_THRESHOLD = int(
    os.environ.get('LABSCAN_GLARE_THRESHOLD', '250'))
GLARE_MIN_BLOB_AREA = int(
    os.environ.get('LABSCAN_GLARE_MIN_BLOB_AREA', '40'))
# A specular glare spot (light shining through/reflecting off the gaps
# between wells) is a smooth, near-uniformly bright patch. A real DataMatrix
# candidate is always a strong mix of dark modules and light background
# inside its own bounding box, so it has much higher pixel std deviation.
# These two thresholds separate the two cases before a candidate is ever
# handed to the decoder.
GLARE_BLOB_SATURATION_RATIO = float(
    os.environ.get('LABSCAN_GLARE_BLOB_SATURATION_RATIO', '0.55'))
GLARE_BLOB_MIN_STD = float(
    os.environ.get('LABSCAN_GLARE_BLOB_MIN_STD', '30'))


def get_configured_env_var(name):
    value = os.environ.get(name, '').strip()
    if value:
        return value

    if os.name != 'nt':
        return ''

    try:
        import winreg
    except Exception:
        return ''

    locations = (
        (winreg.HKEY_CURRENT_USER, r'Environment'),
        (winreg.HKEY_LOCAL_MACHINE,
         r'SYSTEM\CurrentControlSet\Control\Session Manager\Environment'),
    )
    for root, path in locations:
        try:
            with winreg.OpenKey(root, path) as key:
                value, _ = winreg.QueryValueEx(key, name)
                value = str(value).strip()
                if value:
                    os.environ[name] = value
                    return value
        except FileNotFoundError:
            continue
        except OSError:
            continue

    return ''


@app.route('/api/scan/start', methods=['POST'])
def start_scan():
    from flask import request
    data = request.json
    rows = data.get('rows', 8)
    cols = data.get('cols', 12)
    row_labels = data.get('rowLabels', list('ABCDEFGHIJKLMNOP')[:rows])
    scanner_name = data.get('scanner', '')

    global scan_state
    scan_state = {'running': True, 'progress': 0,
                  'message': f'Received scanner name: "{scanner_name}"', 'results': [], 'done': False,
                  'demoMode': False, 'glareDetected': False, 'glareRegionCount': 0,
                  'imageReady': False, 'imageUpdatedAt': 0, 'wellRects': [],
                  'imageWidth': 0, 'imageHeight': 0}

    thread = threading.Thread(target=run_scan, args=(
        rows, cols, row_labels, scanner_name))
    thread.daemon = True
    thread.start()

    return jsonify({'success': True})


@app.route('/api/scan/progress')
def scan_progress():
    return jsonify(scan_state)


@app.route('/api/scan/image')
def scan_image():
    path = scan_state.get('imagePath')
    if not path or not os.path.isfile(path):
        return jsonify({'error': 'no image available'}), 404
    return send_file(path, mimetype='image/jpeg')


@app.route('/api/calibration/reference', methods=['POST'])
def capture_calibration_reference():
    """
    Capture the current, empty plate bed as this scanner's ambient-light
    reference frame. Scan the bed empty (no plate) under the lighting the
    scanner will actually be used in, then call this once — subsequent
    scans flat-field against this real background instead of guessing one
    from each individual scan. Re-run it whenever the room lighting setup
    changes materially.
    """
    import cv2

    data = request.json or {}
    scanner_name = data.get('scanner', '')
    if not scanner_name:
        return jsonify({'success': False, 'error': 'scanner is required'}), 400

    try:
        image_path = capture_image(scanner_name, 8, 12)
        gray = cv2.imread(image_path, cv2.IMREAD_GRAYSCALE)
        if gray is None:
            raise Exception(f'Could not load captured image: {image_path}')
        save_reference_frame(scanner_name, gray)
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500

    return jsonify({
        'success': True,
        'referencePath': reference_frame_path(scanner_name),
    })


@app.route('/api/calibration/reference', methods=['DELETE'])
def clear_calibration_reference():
    scanner_name = request.args.get('scanner', '')
    if not scanner_name:
        return jsonify({'success': False, 'error': 'scanner is required'}), 400

    path = reference_frame_path(scanner_name)
    if os.path.isfile(path):
        os.remove(path)
    return jsonify({'success': True})


# ── Image preprocessing (ported from dmscanlib's Image::applyFilters) ──────────

def normalize_decode_input(image_np):
    """
    Keep libdmtx inputs within a predictable size range.
    Very large flatbed crops can turn one failed decode into seconds of work.
    """
    import cv2

    if image_np is None or image_np.size == 0:
        return None

    if len(image_np.shape) == 3:
        image_np = cv2.cvtColor(image_np, cv2.COLOR_BGR2GRAY)

    h, w = image_np.shape[:2]
    if h < DECODE_MIN_CROP_SIDE or w < DECODE_MIN_CROP_SIDE:
        return None

    largest_side = max(h, w)
    if largest_side <= DECODE_MAX_INPUT_SIDE:
        return image_np

    scale = DECODE_MAX_INPUT_SIDE / largest_side
    return cv2.resize(
        image_np,
        (max(1, int(w * scale)), max(1, int(h * scale))),
        interpolation=cv2.INTER_AREA,
    )


def stretch_contrast(gray_np, low_percentile=1.0, high_percentile=99.0):
    import cv2
    import numpy as np

    if gray_np is None or gray_np.size == 0:
        return gray_np

    low, high = np.percentile(gray_np, (low_percentile, high_percentile))
    if high <= low + 1:
        return gray_np.copy()

    stretched = (gray_np.astype(np.float32) - low) * (255.0 / (high - low))
    return np.clip(stretched, 0, 255).astype(np.uint8)


def normalize_illumination(gray_np):
    """
    Correct slow lighting/scanner-bed variation while preserving barcode edges.
    Works for flatbed banding and camera photos with uneven light.
    """
    import cv2

    gray_np = normalize_decode_input(gray_np)
    if gray_np is None:
        return None

    h, w = gray_np.shape[:2]
    sigma = max(9, int(min(h, w) * 0.16))
    background = cv2.GaussianBlur(gray_np, (0, 0), sigmaX=sigma, sigmaY=sigma)
    corrected = cv2.divide(gray_np, background, scale=128)
    corrected = stretch_contrast(corrected, 0.5, 99.5)
    return cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(
        corrected)


def normalize_full_image_for_detection(gray_np, scanner_name=None):
    """
    Full-bed version of illumination correction. Keeps the original dimensions so
    detected barcode coordinates still map directly to the source image.

    When a calibration reference frame exists for this scanner (an empty-bed
    scan captured under current ambient lighting via the calibration route),
    it's used as the real background instead of the blind Gaussian-blur
    estimate — see flat_field_with_reference().
    """
    import cv2

    if gray_np is None or gray_np.size == 0:
        return gray_np

    if len(gray_np.shape) == 3:
        gray_np = cv2.cvtColor(gray_np, cv2.COLOR_BGR2GRAY)

    if scanner_name:
        reference = load_reference_frame(scanner_name)
        if reference is not None:
            corrected = flat_field_with_reference(gray_np, reference)
            if corrected is not None:
                return corrected

    h, w = gray_np.shape[:2]
    sigma = max(31, int(min(h, w) * 0.025))
    background = cv2.GaussianBlur(gray_np, (0, 0), sigmaX=sigma, sigmaY=sigma)
    corrected = cv2.divide(gray_np, background, scale=128)
    corrected = stretch_contrast(corrected, 0.4, 99.7)
    return cv2.createCLAHE(clipLimit=1.8, tileGridSize=(12, 12)).apply(
        corrected)


# ── Ambient-light correction: reference frame, directional gradients, glare ──

def reference_frame_path(scanner_name):
    key = normalize_scanner_name(scanner_name) or 'default'
    return os.path.join(CALIBRATION_DIR, f'{key}_reference.png')


def load_reference_frame(scanner_name):
    """
    Load a previously captured empty-bed reference scan for this scanner, if
    one exists. Returns None when uncalibrated so callers fall back to the
    blind self-referential estimate.
    """
    import cv2

    path = reference_frame_path(scanner_name)
    if not os.path.isfile(path):
        return None
    return cv2.imread(path, cv2.IMREAD_GRAYSCALE)


def save_reference_frame(scanner_name, gray_np):
    import cv2

    os.makedirs(CALIBRATION_DIR, exist_ok=True)
    cv2.imwrite(reference_frame_path(scanner_name), gray_np)


def flat_field_with_reference(gray_np, reference_np):
    """
    Divide out a real captured background (an empty-bed scan under current
    ambient lighting) instead of a blurred estimate of the same image. This
    corrects fixed-pattern effects a self-referential blur cannot — a steady
    directional gradient from a window/lamp near the scanner, dust, etc.
    """
    import cv2

    if reference_np is None:
        return None
    if reference_np.shape != gray_np.shape:
        reference_np = cv2.resize(
            reference_np, (gray_np.shape[1], gray_np.shape[0]),
            interpolation=cv2.INTER_AREA)

    background = cv2.GaussianBlur(reference_np, (0, 0), sigmaX=9, sigmaY=9)
    corrected = cv2.divide(gray_np, background, scale=128)
    corrected = stretch_contrast(corrected, 0.4, 99.7)
    return cv2.createCLAHE(clipLimit=1.8, tileGridSize=(12, 12)).apply(
        corrected)


def estimate_background_plane(gray_np):
    """
    Fit a low-order polynomial surface to the image and use it as the
    illumination background. Ambient light hitting the bed from one side or
    directly above tends to produce a roughly linear/quadratic gradient
    across the plate, which a single-sigma Gaussian blur (built for the
    scanner's own more radial/uniform light) can leave partially uncorrected.
    """
    import cv2
    import numpy as np

    h, w = gray_np.shape[:2]

    # Fit on a small downsampled grid — a plane/quadric needs very few points
    # and this keeps the least-squares solve cheap.
    grid_h, grid_w = 24, 24
    small = cv2.resize(gray_np, (grid_w, grid_h), interpolation=cv2.INTER_AREA)

    ys, xs = np.mgrid[0:grid_h, 0:grid_w]
    xs = xs.astype(np.float64).ravel() / max(1, grid_w - 1)
    ys = ys.astype(np.float64).ravel() / max(1, grid_h - 1)
    zs = small.astype(np.float64).ravel()

    # Quadratic surface: z = a*x^2 + b*y^2 + c*x*y + d*x + e*y + f
    design = np.stack(
        [xs ** 2, ys ** 2, xs * ys, xs, ys, np.ones_like(xs)], axis=1)
    coeffs, _, _, _ = np.linalg.lstsq(design, zs, rcond=None)

    full_ys, full_xs = np.mgrid[0:h, 0:w]
    full_xs = full_xs.astype(np.float64) / max(1, w - 1)
    full_ys = full_ys.astype(np.float64) / max(1, h - 1)
    plane = (
        coeffs[0] * full_xs ** 2 + coeffs[1] * full_ys ** 2
        + coeffs[2] * full_xs * full_ys
        + coeffs[3] * full_xs + coeffs[4] * full_ys + coeffs[5]
    )
    plane = np.clip(plane, 1, 255).astype(np.uint8)
    return plane


def normalize_illumination_planar(gray_np):
    """
    Planar/quadric-background variant of normalize_illumination, for strong
    directional ambient-light gradients that a Gaussian-blur background
    estimate handles poorly.
    """
    import cv2

    gray_np = normalize_decode_input(gray_np)
    if gray_np is None:
        return None

    background = estimate_background_plane(gray_np)
    corrected = cv2.divide(gray_np, background, scale=128)
    corrected = stretch_contrast(corrected, 0.5, 99.5)
    return cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(
        corrected)


def detect_glare_regions(gray_np, threshold=None, min_area=None):
    """
    Find localized near-saturated blobs (specular glare from an overhead
    ambient light reflecting off the glossy plate/wells). Flat-fielding
    can't recover detail already clipped to ~255, so this exists to flag
    the condition and drive a corrective variant, not to undo it.
    """
    import cv2

    threshold = GLARE_DETECTION_THRESHOLD if threshold is None else threshold
    min_area = GLARE_MIN_BLOB_AREA if min_area is None else min_area

    if gray_np is None or gray_np.size == 0:
        return False, []

    _, bright_mask = cv2.threshold(
        gray_np, threshold, 255, cv2.THRESH_BINARY)
    num_labels, _, stats, centroids = cv2.connectedComponentsWithStats(
        bright_mask, connectivity=8)

    blobs = []
    for label in range(1, num_labels):
        area = stats[label, cv2.CC_STAT_AREA]
        if area < min_area:
            continue
        blobs.append({
            'x': int(stats[label, cv2.CC_STAT_LEFT]),
            'y': int(stats[label, cv2.CC_STAT_TOP]),
            'width': int(stats[label, cv2.CC_STAT_WIDTH]),
            'height': int(stats[label, cv2.CC_STAT_HEIGHT]),
            'area': int(area),
            'centroid': (float(centroids[label][0]), float(centroids[label][1])),
        })

    return len(blobs) > 0, blobs


def reduce_glare(gray_np, glare_blobs=None):
    """
    Locally tone down detected glare blobs so they stop dominating adaptive
    thresholding/CLAHE elsewhere in the crop. Does not attempt to recover
    detail already clipped by saturation.
    """
    import cv2
    import numpy as np

    if gray_np is None or gray_np.size == 0:
        return gray_np

    if glare_blobs is None:
        _, glare_blobs = detect_glare_regions(gray_np)
    if not glare_blobs:
        return gray_np

    mask = np.zeros(gray_np.shape, dtype=np.uint8)
    for blob in glare_blobs:
        x, y, w, h = blob['x'], blob['y'], blob['width'], blob['height']
        pad = max(2, int(max(w, h) * 0.25))
        x0, y0 = max(0, x - pad), max(0, y - pad)
        x1 = min(gray_np.shape[1], x + w + pad)
        y1 = min(gray_np.shape[0], y + h + pad)
        mask[y0:y1, x0:x1] = 255
    mask = cv2.GaussianBlur(mask, (0, 0), sigmaX=3, sigmaY=3)

    # A pure gamma curve is an identity map at 255 (already-saturated glare
    # pixels stay 255), so scale toward the image's own non-glare brightness
    # level first, then gamma-shape the result.
    non_glare_level = float(np.median(gray_np[mask < 32])) if np.any(
        mask < 32) else 128.0
    scale_factor = min(1.0, max(0.35, non_glare_level / 255.0))
    scaled = gray_np.astype(np.float32) * scale_factor
    gamma_corrected = np.power(
        np.clip(scaled, 0, 255) / 255.0, 1.6) * 255.0
    gamma_corrected = np.clip(gamma_corrected, 0, 255).astype(np.uint8)

    alpha = mask.astype(np.float32) / 255.0
    blended = (
        gray_np.astype(np.float32) * (1 - alpha)
        + gamma_corrected.astype(np.float32) * alpha
    )
    return np.clip(blended, 0, 255).astype(np.uint8)


def deblur_motion(gray_np, length=5, axis='x', noise=0.018):
    """
    Small Wiener-style motion deblur for scanner smear. It is intentionally
    conservative because ringing can make DataMatrix cells harder to read.
    """
    import numpy as np

    gray_np = normalize_decode_input(gray_np)
    if gray_np is None:
        return None

    h, w = gray_np.shape[:2]
    if length < 3 or h < length or w < length:
        return None

    psf = np.zeros((h, w), dtype=np.float32)
    cy, cx = h // 2, w // 2
    half = length // 2

    if axis == 'y':
        psf[cy - half:cy + half + 1, cx] = 1.0
    else:
        psf[cy, cx - half:cx + half + 1] = 1.0

    psf /= psf.sum()
    psf = np.fft.ifftshift(psf)
    image = gray_np.astype(np.float32) / 255.0
    image_fft = np.fft.fft2(image)
    psf_fft = np.fft.fft2(psf)
    restored = np.fft.ifft2(
        image_fft * np.conj(psf_fft) /
        (np.abs(psf_fft) ** 2 + noise)
    )
    restored = np.real(restored)
    restored = np.clip(restored * 255.0, 0, 255).astype(np.uint8)
    return stretch_contrast(restored, 0.7, 99.3)


def scanner_blur_repair_variants(gray_np):
    """
    Generate focused repairs for scans where modules are smeared by the scanner
    transport or optics. These run on small crops only and are bounded upstream.
    """
    import cv2
    import numpy as np

    gray_np = normalize_decode_input(gray_np)
    if gray_np is None:
        return []

    variants = []
    seen = set()

    def add(image):
        image = normalize_decode_input(image)
        if image is None:
            return
        key = (
            image.shape,
            image.tobytes()[:96],
            image.tobytes()[-96:],
        )
        if key in seen:
            return
        seen.add(key)
        variants.append(image.copy())

    def directional_sharpen(image, axis='x', amount=0.85):
        if axis == 'y':
            kernel = np.array(
                [[0, -amount, 0],
                 [0, 1 + 2 * amount, 0],
                 [0, -amount, 0]],
                dtype=np.float32,
            )
        else:
            kernel = np.array(
                [[0, 0, 0],
                 [-amount, 1 + 2 * amount, -amount],
                 [0, 0, 0]],
                dtype=np.float32,
            )
        return cv2.filter2D(image, -1, kernel)

    base_sources = [gray_np]
    illum = normalize_illumination(gray_np)
    if illum is not None:
        base_sources.append(illum)
    base_sources.append(stretch_contrast(gray_np, 0.5, 99.5))
    base_sources.append(cv2.createCLAHE(
        clipLimit=3.0, tileGridSize=(4, 4)).apply(gray_np))

    for source in base_sources:
        add(source)
        x_sharp = directional_sharpen(source, 'x', 0.95)
        y_sharp = directional_sharpen(source, 'y', 0.75)
        laplace = cv2.addWeighted(
            source, 1.55,
            cv2.GaussianBlur(source, (0, 0), 0.85), -0.55,
            0,
        )
        add(x_sharp)
        add(y_sharp)
        add(laplace)

        for repaired in (x_sharp, y_sharp, laplace):
            _, otsu = cv2.threshold(
                repaired, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
            add(otsu)
            add(cv2.bitwise_not(otsu))

    for axis in ('x', 'y'):
        for length in (3, 5, 7):
            repaired = deblur_motion(gray_np, length=length, axis=axis)
            if repaired is not None:
                add(repaired)

    h, w = gray_np.shape[:2]
    if max(h, w) < DECODE_MAX_INPUT_SIDE * 0.72:
        for scale in (1.6, 2.2):
            resized = cv2.resize(
                gray_np,
                (max(1, int(w * scale)), max(1, int(h * scale))),
                interpolation=cv2.INTER_CUBIC,
            )
            add(resized)
            add(directional_sharpen(resized, 'x', 0.75))

    return variants


def order_quad_points(points):
    import numpy as np

    pts = np.array(points, dtype='float32')
    ordered = np.zeros((4, 2), dtype='float32')
    sums = pts.sum(axis=1)
    diffs = np.diff(pts, axis=1)
    ordered[0] = pts[np.argmin(sums)]
    ordered[2] = pts[np.argmax(sums)]
    ordered[1] = pts[np.argmin(diffs)]
    ordered[3] = pts[np.argmax(diffs)]
    return ordered


def warp_quad(gray_np, points, output_side=None):
    import cv2
    import numpy as np

    if gray_np is None or gray_np.size == 0:
        return None

    box = order_quad_points(points)
    width = max(
        np.linalg.norm(box[1] - box[0]),
        np.linalg.norm(box[2] - box[3]),
    )
    height = max(
        np.linalg.norm(box[2] - box[1]),
        np.linalg.norm(box[3] - box[0]),
    )
    if width < DECODE_MIN_CROP_SIDE or height < DECODE_MIN_CROP_SIDE:
        return None

    if output_side is None:
        output_side = int(max(width, height) * 1.15)
    output_side = max(DECODE_MIN_CROP_SIDE, min(DECODE_MAX_INPUT_SIDE,
                                                int(output_side)))

    dst = np.array([
        [0, 0],
        [output_side - 1, 0],
        [output_side - 1, output_side - 1],
        [0, output_side - 1],
    ], dtype='float32')
    matrix = cv2.getPerspectiveTransform(box, dst)
    return cv2.warpPerspective(
        gray_np,
        matrix,
        (output_side, output_side),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )


def preprocess_well(well_gray_np):
    """
    Apply unsharp mask sharpening — the exact filter dmscanlib used before
    passing each well crop to libdmtx. Boosts barcode edges without
    destroying the underlying signal the way naive contrast boost does.
    """
    import cv2
    import numpy as np

    sigma = 15
    threshold = 5
    amount = 1.0

    blurred = cv2.GaussianBlur(well_gray_np, (0, 0), sigma)
    low_contrast_mask = (
        np.abs(well_gray_np.astype(np.int16) -
               blurred.astype(np.int16)) < threshold
    )
    sharpened = (
        well_gray_np.astype(np.float32) * (1 + amount)
        + blurred.astype(np.float32) * (-amount)
    )
    sharpened = np.clip(sharpened, 0, 255).astype(np.uint8)

    # In low-contrast regions keep the original pixel (dmscanlib behaviour)
    result = sharpened.copy()
    result[low_contrast_mask] = well_gray_np[low_contrast_mask]
    return result


def dmscanlib_region_search_options(candidate):
    """
    Compute libdmtx region-search bounds scaled to this specific crop's
    size, matching dmscanlib's approach of sizing the search relative to
    the well rectangle rather than leaving libdmtx's generic defaults to
    guess how big the barcode is within the crop.
    """
    mindim = min(candidate.shape[:2])
    min_edge = max(1, int(DMSCANLIB_MIN_EDGE_FACTOR * mindim))
    max_edge = max(min_edge + 1, int(DMSCANLIB_MAX_EDGE_FACTOR * mindim))
    gap_size = max(1, int(DMSCANLIB_SCAN_GAP_FACTOR * mindim))
    return {
        'min_edge': min_edge,
        'max_edge': max_edge,
        'gap_size': gap_size,
        'deviation': DMSCANLIB_SQUARE_DEVIATION,
        'threshold': DMSCANLIB_EDGE_THRESHOLD,
        'corrections': DMSCANLIB_CORRECTIONS,
    }


def is_plausible_barcode_text(text):
    if not text:
        return False

    text = text.strip()
    if len(text) < 10 or len(text) > 10:
        return False

    # Current lab tube codes are four uppercase letters followed by six digits.
    # This rejects partial/garbled libdmtx reads such as NUAC85 or NU64k99871707.
    return re.fullmatch(BARCODE_TEXT_PATTERN, text) is not None


def decode_raw_crop_once(crop):
    """
    A single, unprocessed attempt on a crop's raw pixels using both
    decoder engines -- no preprocessing variants, no shrink sweep. Used as
    a cheap pre-pass before any derived-variant generation; see the caller
    in decode_crop_variants for why this exists.

    zxing-cpp is tried here too, not just as decode_crop_variants' final
    last-resort rescue: some real codes -- confirmed against a real scan,
    DataMatrix symbols rotated ~45 degrees -- are ones libdmtx cannot
    decode at ANY timeout, while zxing-cpp reads them instantly. Only
    giving zxing a shot after libdmtx exhausts its entire budget meant
    those wells could only ever succeed by burning the full per-well time
    budget -- a razor-thin margin that held up in isolated testing but
    still failed in the real scan (confirmed: identical replay succeeded
    consistently in isolation, yet the live run reported these wells as
    outright failures). Trying zxing here, cheaply, on the raw pixels
    resolves such wells in milliseconds instead of at the very edge of
    the time budget.
    """
    from pylibdmtx.pylibdmtx import decode as dmtx_decode
    from PIL import Image as PILImage

    normalized = normalize_decode_input(crop)
    if normalized is None:
        return None

    try:
        results = dmtx_decode(
            PILImage.fromarray(normalized),
            timeout=DECODE_DMTX_TIMEOUT_MS,
            max_count=1,
            shrink=1,
        )
    except Exception:
        results = None

    if results:
        decoded_text = results[0].data.decode(
            'utf-8', errors='replace').strip()
        if is_plausible_barcode_text(decoded_text):
            return decoded_text

    try:
        import zxingcpp
        zxing_results = zxingcpp.read_barcodes(
            normalized, formats=zxingcpp.BarcodeFormat.DataMatrix)
    except ImportError:
        zxing_results = []
    except Exception:
        zxing_results = []

    for result in zxing_results:
        if not result.text:
            continue
        decoded_text = result.text.strip()
        if is_plausible_barcode_text(decoded_text):
            return decoded_text

    return None


def zxing_scale_variants(image):
    """
    Yield an image plus bordered, downscaled versions of it for zxing-cpp
    specifically. Ported from baseScan (FrankBaseScan/read_barcodes.py):
    "ZXing fails when the code occupies most of the frame, so we downscale
    rather than upscale, and add a small border to give the finder pattern
    room." Our own preprocessing leans toward upscaling (tuned for
    libdmtx's region search — see scaled_dmtx_timeout_ms), so this gives
    zxing a class of variant it otherwise never sees.
    """
    import cv2

    yield image

    bordered = cv2.copyMakeBorder(
        image, 20, 20, 20, 20, cv2.BORDER_CONSTANT, value=0)
    for scale in (0.5, 0.75):
        h, w = bordered.shape[:2]
        small_w = max(1, int(w * scale))
        small_h = max(1, int(h * scale))
        yield cv2.resize(
            bordered, (small_w, small_h), interpolation=cv2.INTER_AREA)


def decode_with_zxing(attempts, budget_seconds, label=None, diagnostics=None):
    """
    Second-engine sweep over the same preprocessed variants libdmtx already
    tried. zxing-cpp (ZXing-C++) has a different decode implementation than
    libdmtx and recovers some DataMatrix reads libdmtx can't, without
    touching libdmtx's own timeouts/budgets. Only called after libdmtx has
    already failed a well, so it never slows down wells that decode fine.
    """
    try:
        import zxingcpp
    except ImportError:
        return None

    started_at = time.monotonic()
    attempted_count = 0
    for image in attempts:
        for variant in zxing_scale_variants(image):
            if time.monotonic() - started_at > budget_seconds:
                return None
            attempted_count += 1
            try:
                results = zxingcpp.read_barcodes(
                    variant, formats=zxingcpp.BarcodeFormat.DataMatrix)
            except Exception:
                continue
            for result in results:
                if not result.text:
                    continue
                decoded_text = result.text.strip()
                if not is_plausible_barcode_text(decoded_text):
                    if diagnostics is not None:
                        diagnostics['rejectedTexts'].append(decoded_text)
                    continue
                if DECODE_TIMING_ENABLED:
                    print(
                        f'[TIMING] zxing decoded {label or "crop"} '
                        f'in {time.monotonic() - started_at:.2f}s '
                        f'after {attempted_count} attempts'
                    )
                return decoded_text
    return None


def scaled_dmtx_timeout_ms(candidate, remaining_seconds):
    """
    Per-attempt libdmtx timeout scaled to this candidate's pixel area (see
    DECODE_DMTX_TIMEOUT_BASELINE_SIDE above for why). Never exceeds
    whatever time budget actually remains for this well.
    """
    baseline_area = (
        DECODE_DMTX_TIMEOUT_BASELINE_SIDE * DECODE_DMTX_TIMEOUT_BASELINE_SIDE
    )
    area = candidate.shape[0] * candidate.shape[1]
    scale = max(1.0, area / baseline_area)
    scale = min(scale, DECODE_DMTX_TIMEOUT_MAX_MULTIPLIER)
    timeout_ms = DECODE_DMTX_TIMEOUT_MS * scale
    remaining_ms = max(0.0, remaining_seconds) * 1000
    return int(min(timeout_ms, remaining_ms))


def decode_well(well_gray_np, label=None, budget_seconds=None,
                max_attempts=None, diagnostics=None):
    """
    Decode a single well image (grayscale numpy array).
    Mirrors dmscanlib's two-attempt strategy:
      1st attempt — full resolution
      2nd attempt — scaled down (shrink+1), helps when the barcode is large
                    relative to the crop window
    Returns the decoded string or None.

    max_attempts is the PRIMARY stopping condition (see
    DECODE_SLOW_PATH_MAX_ATTEMPTS above for why); budget_seconds is a
    safety-ceiling backstop only, generous enough that it shouldn't
    trigger under normal conditions.
    """
    from pylibdmtx.pylibdmtx import decode as dmtx_decode
    from PIL import Image as PILImage
    import cv2

    started_at = time.monotonic()
    if diagnostics is not None:
        diagnostics.setdefault('attempts', 0)
        diagnostics.setdefault('rejectedTexts', [])
    budget_seconds = (
        DECODE_WELL_SAFETY_CEILING_SECONDS
        if budget_seconds is None
        else budget_seconds
    )
    max_attempts = (
        DECODE_SLOW_PATH_MAX_ATTEMPTS
        if max_attempts is None
        else max_attempts
    )

    well_gray_np = normalize_decode_input(well_gray_np)
    if well_gray_np is None:
        if diagnostics is not None:
            diagnostics['reason'] = 'invalid-crop'
        return None

    processed = preprocess_well(well_gray_np)
    illum = normalize_illumination(well_gray_np)
    if illum is None:
        illum = well_gray_np
    illum_processed = preprocess_well(illum)
    illum_planar = normalize_illumination_planar(well_gray_np)
    if illum_planar is None:
        illum_planar = illum
    has_glare, glare_blobs = detect_glare_regions(well_gray_np)
    glare_reduced = (
        reduce_glare(well_gray_np, glare_blobs) if has_glare else well_gray_np
    )
    clahe = cv2.createCLAHE(
        clipLimit=2.0, tileGridSize=(4, 4)).apply(well_gray_np)
    clahe_strong = cv2.createCLAHE(
        clipLimit=4.0, tileGridSize=(3, 3)).apply(well_gray_np)
    _, otsu = cv2.threshold(well_gray_np, 0, 255,
                            cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    _, illum_otsu = cv2.threshold(illum, 0, 255,
                                  cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    adaptive_mean = cv2.adaptiveThreshold(
        well_gray_np, 255, cv2.ADAPTIVE_THRESH_MEAN_C,
        cv2.THRESH_BINARY, 31, 7)
    adaptive_gaussian = cv2.adaptiveThreshold(
        well_gray_np, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
        cv2.THRESH_BINARY, 31, 7)
    adaptive_gaussian_tight = cv2.adaptiveThreshold(
        illum, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
        cv2.THRESH_BINARY, 21, 3)
    equalized = cv2.equalizeHist(well_gray_np)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (2, 2))
    otsu_open = cv2.morphologyEx(otsu, cv2.MORPH_OPEN, kernel, iterations=1)
    illum_otsu_close = cv2.morphologyEx(
        illum_otsu, cv2.MORPH_CLOSE, kernel, iterations=1)

    def with_quiet_zone(image, ratio=0.18, value=255):
        h, w = image.shape
        border = max(8, int(min(h, w) * ratio))
        return cv2.copyMakeBorder(
            image,
            border,
            border,
            border,
            border,
            cv2.BORDER_CONSTANT,
            value=value
        )

    attempts = [
        well_gray_np,
        clahe,
        otsu,
        illum,
        illum_planar,
        glare_reduced,
        processed,
        illum_processed,
        clahe_strong,
        equalized,
        illum_otsu,
        otsu_open,
        illum_otsu_close,
        adaptive_mean,
        adaptive_gaussian,
        adaptive_gaussian_tight,
        cv2.bitwise_not(well_gray_np),
        cv2.bitwise_not(illum),
        cv2.bitwise_not(processed),
        cv2.bitwise_not(illum_processed),
        cv2.bitwise_not(clahe),
        cv2.bitwise_not(clahe_strong),
        cv2.bitwise_not(equalized),
        cv2.bitwise_not(otsu),
        cv2.bitwise_not(illum_otsu),
        cv2.bitwise_not(adaptive_mean),
        cv2.bitwise_not(adaptive_gaussian),
        cv2.bitwise_not(adaptive_gaussian_tight),
        with_quiet_zone(well_gray_np, value=255),
        with_quiet_zone(illum, value=255),
        with_quiet_zone(processed, value=255),
        with_quiet_zone(illum_processed, value=255),
        with_quiet_zone(clahe, value=255),
        with_quiet_zone(clahe_strong, value=255),
        with_quiet_zone(equalized, value=255),
        with_quiet_zone(otsu, value=255),
        with_quiet_zone(illum_otsu, value=255),
        with_quiet_zone(adaptive_gaussian, value=255),
        with_quiet_zone(adaptive_gaussian_tight, value=255),
        with_quiet_zone(cv2.bitwise_not(otsu), value=255),
        with_quiet_zone(cv2.bitwise_not(illum_otsu), value=255),
        with_quiet_zone(cv2.bitwise_not(well_gray_np), value=255),
        with_quiet_zone(cv2.bitwise_not(processed), value=255),
    ]

    # Attempt 2 — scale to 75 % (dmscanlib's shrink+1 fallback)
    for image in (
        well_gray_np,
        illum,
        processed,
        illum_processed,
        clahe,
        clahe_strong,
        otsu,
        illum_otsu,
        adaptive_gaussian,
        adaptive_gaussian_tight,
    ):
        ih, iw = image.shape
        for scale in (0.75, 1.35):
            attempts.append(cv2.resize(
                image,
                (max(1, int(iw * scale)), max(1, int(ih * scale))),
                interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_CUBIC,
            ))

    seen_attempts = set()
    attempted_count = 0
    for attempt in attempts:
        # libdmtx handles DataMatrix orientation internally. Explicitly trying
        # four rotations multiplied slow searches without adding useful input.
        oriented_attempts = [attempt]

        for oriented in oriented_attempts:
            elapsed = time.monotonic() - started_at
            if attempted_count >= max_attempts or elapsed > budget_seconds:
                if DECODE_TIMING_ENABLED:
                    print(
                        f'[TIMING] dmtx attempt budget hit for '
                        f'{label or "crop"} after {attempted_count} attempts '
                        f'in {elapsed:.2f}s'
                    )
                if diagnostics is not None:
                    diagnostics['reason'] = (
                        'max-attempts-reached'
                        if attempted_count >= max_attempts
                        else 'safety-ceiling-exceeded'
                    )
                    diagnostics['elapsedSeconds'] = round(elapsed, 3)
                    diagnostics['attempts'] = attempted_count
                return None

            oriented_key = (
                oriented.shape,
                oriented.tobytes()[:128],
                oriented.tobytes()[-128:]
            )
            if oriented_key in seen_attempts:
                continue
            seen_attempts.add(oriented_key)

            for candidate in (oriented,):
                elapsed = time.monotonic() - started_at
                if attempted_count >= max_attempts or elapsed > budget_seconds:
                    if DECODE_TIMING_ENABLED:
                        print(
                            f'[TIMING] dmtx attempt budget hit for '
                            f'{label or "crop"} after {attempted_count} '
                            f'attempts in {elapsed:.2f}s'
                        )
                    if diagnostics is not None:
                        diagnostics['reason'] = (
                            'max-attempts-reached'
                            if attempted_count >= max_attempts
                            else 'safety-ceiling-exceeded'
                        )
                        diagnostics['elapsedSeconds'] = round(elapsed, 3)
                        diagnostics['attempts'] = attempted_count
                    return None

                # Test more meaningful image variants first. Extra shrink
                # levels are deferred until the quick representations have
                # had a chance at native resolution.
                base_options = (
                    ({'shrink': 1},)
                    if attempted_count < 18
                    else ({'shrink': 1}, {'shrink': 2}, {'shrink': 3})
                )
                # dmscanlib-tuned region search (see
                # dmscanlib_region_search_options) is appended as a single
                # extra attempt, never substituted for the default search:
                # it assumes a specific crop-tightness convention that won't
                # match every one of our variants, so it only gets a turn
                # after the proven default search has already failed on
                # this image — this can only add new successes, never take
                # one away. Only one extra attempt (not one per shrink
                # level) to keep its cost to the crop-group budget small.
                region_search_options = dmscanlib_region_search_options(
                    candidate)
                dmtx_options = base_options + (
                    {**base_options[0], **region_search_options},
                )

                for option in dmtx_options:
                    elapsed = time.monotonic() - started_at
                    if attempted_count >= max_attempts or elapsed > budget_seconds:
                        if DECODE_TIMING_ENABLED:
                            print(
                                f'[TIMING] dmtx attempt budget hit for '
                                f'{label or "crop"} after {attempted_count} '
                                f'attempts in {elapsed:.2f}s'
                            )
                        if diagnostics is not None:
                            diagnostics['reason'] = (
                                'max-attempts-reached'
                                if attempted_count >= max_attempts
                                else 'safety-ceiling-exceeded'
                            )
                            diagnostics['elapsedSeconds'] = round(elapsed, 3)
                            diagnostics['attempts'] = attempted_count
                        return None

                    attempted_count += 1
                    if diagnostics is not None:
                        diagnostics['attempts'] = attempted_count
                    attempt_started_at = time.monotonic()
                    attempt_timeout_ms = scaled_dmtx_timeout_ms(
                        candidate, budget_seconds - elapsed)
                    results = dmtx_decode(
                        PILImage.fromarray(candidate),
                        timeout=attempt_timeout_ms,
                        max_count=1,
                        **option,
                    )
                    attempt_elapsed = time.monotonic() - attempt_started_at
                    if (DECODE_TIMING_ENABLED
                            and attempt_elapsed > DECODE_SLOW_LOG_SECONDS):
                        print(
                            f'[TIMING] slow dmtx attempt for '
                            f'{label or "crop"}: {attempt_elapsed:.2f}s '
                            f'shape={candidate.shape} option={option}'
                        )
                    if results:
                        decoded_text = results[0].data.decode(
                            'utf-8', errors='replace').strip()
                        if not is_plausible_barcode_text(decoded_text):
                            if diagnostics is not None:
                                diagnostics['rejectedTexts'].append(
                                    decoded_text)
                            if DECODE_TIMING_ENABLED:
                                print(
                                    f'[TIMING] rejected implausible dmtx '
                                    f'result for {label or "crop"}: '
                                    f'{decoded_text!r}'
                                )
                            continue

                        if diagnostics is not None:
                            diagnostics['decodedBy'] = 'dmtx'
                        if DECODE_TIMING_ENABLED:
                            print(
                                f'[TIMING] dmtx decoded {label or "crop"} '
                                f'in {time.monotonic() - started_at:.2f}s '
                                f'after {attempted_count} attempts '
                                f'option={option}'
                            )
                        return decoded_text

    elapsed = time.monotonic() - started_at
    if DECODE_TIMING_ENABLED and elapsed > DECODE_SLOW_LOG_SECONDS:
        print(
            f'[TIMING] dmtx failed {label or "crop"} '
            f'in {elapsed:.2f}s after {attempted_count} attempts'
        )

    if diagnostics is not None:
        diagnostics['reason'] = (
            'invalid-barcode-text'
            if diagnostics.get('rejectedTexts')
            else 'no-datamatrix-result'
        )
        diagnostics['elapsedSeconds'] = round(
            time.monotonic() - started_at, 3)
        diagnostics['attempts'] = attempted_count
    return None


# ── Plate detection & well-grid extraction ─────────────────────────────────────

FRAME_X_RATIO = 0.04
FRAME_Y_RATIO = 0.03
CELL_SEARCH_PAD = 0.04
BARCODE_MARGIN_RATIO = 0.18
FALLBACK_BARCODE_RATIO = 0.82
BARCODE_DETECTION_PERCENTILES = (94, 92, 90, 88, 85)
PLATE_CONTOUR_THRESHOLDS = (15, 20, 25, 30, 35, 40, 50, 60)
DECODE_PLATE_MAX_HEIGHT = 1100


def find_plate_contour(full_img, rows, cols):
    import cv2

    ih, iw = full_img.shape
    expected_aspect = max(rows, cols) / max(1, min(rows, cols))
    best = None
    best_score = -1

    for threshold in PLATE_CONTOUR_THRESHOLDS:
        _, mask = cv2.threshold(full_img, threshold,
                                255, cv2.THRESH_BINARY_INV)
        contours, _ = cv2.findContours(
            mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

        for contour in contours:
            area = cv2.contourArea(contour)
            area_ratio = area / (iw * ih)
            if area_ratio < 0.04:
                continue
            if area_ratio > 0.80:
                continue

            x, y, w, h = cv2.boundingRect(contour)
            if w < iw * 0.20 or h < ih * 0.20:
                continue
            if w > iw * 0.95 and h > ih * 0.95:
                continue

            rect = cv2.minAreaRect(contour)
            rw, rh = rect[1]
            if rw <= 0 or rh <= 0:
                continue

            aspect = max(rw, rh) / min(rw, rh)
            if aspect < 1.1 or aspect > 2.4:
                continue

            fill = area / max(1, w * h)
            aspect_score = 1 / (1 + abs(aspect - expected_aspect))
            fill_score = min(fill, 1.0)
            area_score = area_ratio
            score = (area_score * 2.0) + aspect_score + fill_score

            if score > best_score:
                best = contour
                best_score = score

    return best


def order_plate_points(points):
    import numpy as np

    pts = np.array(points, dtype='float32')
    ordered = np.zeros((4, 2), dtype='float32')
    sums = pts.sum(axis=1)
    diffs = np.diff(pts, axis=1)
    ordered[0] = pts[np.argmin(sums)]
    ordered[2] = pts[np.argmax(sums)]
    ordered[1] = pts[np.argmin(diffs)]
    ordered[3] = pts[np.argmax(diffs)]
    return ordered


def straighten_plate(full_img, contour):
    import cv2
    import numpy as np

    rect = cv2.minAreaRect(contour)
    box = order_plate_points(cv2.boxPoints(rect))
    width = int(max(np.linalg.norm(box[1] - box[0]),
                    np.linalg.norm(box[2] - box[3])))
    height = int(max(np.linalg.norm(box[2] - box[1]),
                     np.linalg.norm(box[3] - box[0])))
    if width < 1 or height < 1:
        raise Exception('Plate contour is too small to straighten')

    dst = np.array([
        [0, 0],
        [width - 1, 0],
        [width - 1, height - 1],
        [0, height - 1],
    ], dtype='float32')
    matrix = cv2.getPerspectiveTransform(box, dst)
    return cv2.warpPerspective(full_img, matrix, (width, height),
                               flags=cv2.INTER_LINEAR,
                               borderMode=cv2.BORDER_CONSTANT,
                               borderValue=0)


def orient_plate_by_a1_notch(plate_crop):
    import cv2

    ph, pw = plate_crop.shape
    cs = max(40, int(min(ph, pw) * 0.10))
    corners = {
        'TL': plate_crop[:cs, :cs].mean(),
        'TR': plate_crop[:cs, -cs:].mean(),
        'BL': plate_crop[-cs:, :cs].mean(),
        'BR': plate_crop[-cs:, -cs:].mean(),
    }
    notch = max(corners, key=corners.get)
    rotations = {
        'TR': cv2.ROTATE_90_COUNTERCLOCKWISE,
        'BR': cv2.ROTATE_180,
        'BL': cv2.ROTATE_90_CLOCKWISE,
    }
    if notch in rotations:
        plate_crop = cv2.rotate(plate_crop, rotations[notch])
    return plate_crop


def get_grid_geometry(plate_np, rows, cols):
    ph, pw = plate_np.shape
    frame_x = int(pw * FRAME_X_RATIO)
    frame_y = int(ph * FRAME_Y_RATIO)
    inner_w = pw - 2 * frame_x
    inner_h = ph - 2 * frame_y
    return {
        'frame_x': frame_x,
        'frame_y': frame_y,
        'cell_w': inner_w / cols,
        'cell_h': inner_h / rows,
    }


def clamp_rect(x1, y1, x2, y2, max_w, max_h):
    x1, y1 = max(0, x1), max(0, y1)
    x2, y2 = min(max_w, x2), min(max_h, y2)
    if x2 <= x1:
        x2 = min(max_w, x1 + 1)
    if y2 <= y1:
        y2 = min(max_h, y1 + 1)
    return x1, y1, x2, y2


def rect_from_candidate(candidate, max_w, max_h, margin=1.28):
    x, y, w, h = candidate[:4]
    cx = x + (w / 2)
    cy = y + (h / 2)
    side = max(w, h) * margin
    return clamp_rect(int(cx - side / 2), int(cy - side / 2),
                      int(cx + side / 2), int(cy + side / 2), max_w, max_h)


def prepare_plate(image_path, rows, cols):
    """
    Load the scanner image, find the plate, deskew it, detect A1 orientation.
    Returns a grayscale numpy array of just the plate, ready for well cropping.
    """
    import cv2

    full_img = cv2.imread(image_path, cv2.IMREAD_GRAYSCALE)
    if full_img is None:
        raise Exception(f'Could not load image: {image_path}')

    # ── Step 1: find the plate via contour detection ──────────────────────────
    largest = find_plate_contour(full_img, rows, cols)
    if largest is None:
        raise Exception('No plate contour found in image')

    plate_crop = straighten_plate(full_img, largest)
    plate_crop = orient_plate_by_a1_notch(plate_crop)

    ph, pw = plate_crop.shape
    if cols > rows and ph > pw:
        plate_crop = cv2.rotate(plate_crop, cv2.ROTATE_90_CLOCKWISE)
    elif rows > cols and pw > ph:
        plate_crop = cv2.rotate(plate_crop, cv2.ROTATE_90_CLOCKWISE)

    return plate_crop


def normalize_plate_for_decoding(plate_np):
    """
    High-DPI flatbed scans can contain scanner streaking/blur that hurts
    DataMatrix decoding. Downsample large plates to a stable effective DPI.
    """
    import cv2

    ph, pw = plate_np.shape
    if ph <= DECODE_PLATE_MAX_HEIGHT:
        return plate_np

    scale = DECODE_PLATE_MAX_HEIGHT / ph
    target_w = max(1, int(pw * scale))
    normalized = cv2.resize(plate_np, (target_w, DECODE_PLATE_MAX_HEIGHT),
                            interpolation=cv2.INTER_AREA)
    print(
        f'[DEBUG] normalized plate for decoding: {plate_np.shape} -> {normalized.shape}')
    return normalized


def region_looks_like_glare(source_gray, x, y, w, h):
    """
    Reject candidate boxes that are actually specular glare rather than a
    barcode. Overhead ambient light shining through/reflecting off the gaps
    between wells produces bright, roughly square patches that the
    brightness-threshold candidate detectors below can mistake for a
    DataMatrix — but unlike a real barcode (a strong mix of near-black
    modules and near-white background, so a high pixel std deviation), a
    glare patch is mostly uniformly near-saturated with little internal
    contrast. source_gray must be the *unthresholded* grayscale crop the
    candidate box was found in, not the binary mask.
    """
    import numpy as np

    if source_gray is None or source_gray.size == 0 or w <= 0 or h <= 0:
        return False

    region = source_gray[y:y + h, x:x + w]
    if region.size == 0:
        return False

    saturation_ratio = float(np.mean(region >= GLARE_DETECTION_THRESHOLD))
    std_dev = float(np.std(region))
    return (
        saturation_ratio >= GLARE_BLOB_SATURATION_RATIO
        and std_dev < GLARE_BLOB_MIN_STD
    )


def detect_barcode_candidates(plate_np, rows, cols):
    import cv2
    import numpy as np

    ph, pw = plate_np.shape
    geom = get_grid_geometry(plate_np, rows, cols)
    min_size = max(24, min(geom['cell_w'], geom['cell_h']) * 0.18)
    max_size = min(max(geom['cell_w'], geom['cell_h'])
                   * 0.95, pw * 0.08, ph * 0.08)
    blur = cv2.GaussianBlur(plate_np, (3, 3), 0)
    best = []
    target = rows * cols

    for percentile in BARCODE_DETECTION_PERCENTILES:
        cutoff = max(45, float(np.percentile(blur, percentile)))
        mask = (blur > cutoff).astype('uint8') * 255
        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (7, 7))
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel, iterations=1)
        contours, _ = cv2.findContours(
            mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

        candidates = []
        for contour in contours:
            x, y, w, h = cv2.boundingRect(contour)
            area = cv2.contourArea(contour)
            if w < min_size or h < min_size or w > max_size or h > max_size:
                continue
            fill = area / max(1, w * h)
            squareness = min(w, h) / max(w, h)
            if squareness < 0.45 or fill < 0.18:
                continue
            if region_looks_like_glare(plate_np, x, y, w, h):
                continue
            score = area * fill * squareness
            candidates.append((x, y, w, h, score))

        if len(candidates) == target:
            return candidates
        if not best or abs(len(candidates) - target) < abs(len(best) - target):
            best = candidates

    return best


def detect_barcode_layout(plate_np, rows, cols):
    candidates = detect_barcode_candidates(plate_np, rows, cols)
    target = rows * cols
    if len(candidates) < target:
        print(
            f'[DEBUG] detected {len(candidates)} barcode candidates; expected {target}')

    ph, pw = plate_np.shape
    selected = sorted(candidates, key=lambda item: item[4], reverse=True)[
        :target]
    selected = sorted(selected, key=lambda item: (item[1] + item[3] / 2,
                                                  item[0] + item[2] / 2))
    layout = {}
    for row_idx in range(rows):
        row = selected[row_idx * cols:(row_idx + 1) * cols]
        row = sorted(row, key=lambda item: item[0] + item[2] / 2)
        for col_idx, candidate in enumerate(row):
            if col_idx >= cols:
                break
            layout[(row_idx, col_idx)] = rect_from_candidate(candidate, pw, ph)

    print(f'[DEBUG] barcode layout has {len(layout)} detected positions')
    return layout


def get_barcode_rect(plate_np, row_idx, col_idx, rows, cols, barcode_layout=None):
    if barcode_layout and (row_idx, col_idx) in barcode_layout:
        return barcode_layout[(row_idx, col_idx)]

    import cv2
    import numpy as np

    ph, pw = plate_np.shape
    geom = get_grid_geometry(plate_np, rows, cols)
    cell_w = geom['cell_w']
    cell_h = geom['cell_h']
    x0 = int(geom['frame_x'] + col_idx * cell_w)
    y0 = int(geom['frame_y'] + row_idx * cell_h)
    x3 = int(geom['frame_x'] + (col_idx + 1) * cell_w)
    y3 = int(geom['frame_y'] + (row_idx + 1) * cell_h)

    search_pad_x = int(cell_w * CELL_SEARCH_PAD)
    search_pad_y = int(cell_h * CELL_SEARCH_PAD)
    sx1 = max(0, x0 + search_pad_x)
    sy1 = max(0, y0 + search_pad_y)
    sx2 = min(pw, x3 - search_pad_x)
    sy2 = min(ph, y3 - search_pad_y)
    cell = plate_np[sy1:sy2, sx1:sx2]

    if cell.size:
        bright_cutoff = max(50, float(np.percentile(cell, 90)))
        mask = (cell > bright_cutoff).astype('uint8') * 255
        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (9, 9))
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel, iterations=1)
        contours, _ = cv2.findContours(
            mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)

        candidates = []
        min_size = max(18, cell_w * 0.18)
        max_size = min(cell_w * 1.10, cell_h * 0.65)
        for contour in contours:
            x, y, w, h = cv2.boundingRect(contour)
            area = cv2.contourArea(contour)
            if w < min_size or h < min_size or w > max_size or h > max_size:
                continue
            fill = area / max(1, w * h)
            squareness = min(w, h) / max(w, h)
            if squareness < 0.45:
                continue
            if region_looks_like_glare(cell, x, y, w, h):
                continue
            candidates.append((area * fill * squareness, x, y, w, h))

        if candidates:
            _, x, y, w, h = max(candidates, key=lambda item: item[0])
            cx = sx1 + x + (w / 2)
            cy = sy1 + y + (h / 2)
            side = max(w, h) * (1 + BARCODE_MARGIN_RATIO)
            side = min(side, cell_w * 0.95, cell_h * 0.55)
            return clamp_rect(int(cx - side / 2), int(cy - side / 2),
                              int(cx + side / 2), int(cy + side / 2), pw, ph)

    side = min(cell_w * FALLBACK_BARCODE_RATIO, cell_h * 0.55)
    cx = x0 + cell_w / 2
    cy = y0 + cell_h / 2
    return clamp_rect(int(cx - side / 2), int(cy - side / 2),
                      int(cx + side / 2), int(cy + side / 2), pw, ph)


def crop_well(plate_np, row_idx, col_idx, rows, cols, barcode_layout=None):
    """
    Return the square DataMatrix crop for one well.
    """
    x1, y1, x2, y2 = get_barcode_rect(
        plate_np, row_idx, col_idx, rows, cols, barcode_layout)
    return plate_np[y1:y2, x1:x2]


def expand_rect_around_center(rect, max_w, max_h, factor, max_side=None):
    x1, y1, x2, y2 = rect
    cx = (x1 + x2) / 2
    cy = (y1 + y2) / 2
    side = max(x2 - x1, y2 - y1) * factor

    if max_side is not None:
        side = min(side, max_side)

    return clamp_rect(
        int(cx - side / 2),
        int(cy - side / 2),
        int(cx + side / 2),
        int(cy + side / 2),
        max_w,
        max_h,
    )


def unique_rects(rects):
    seen = set()
    unique = []

    for rect in rects:
        key = tuple(rect)
        if key in seen:
            continue
        seen.add(key)
        unique.append(rect)

    return unique


def append_guarded_crop(crops, image_np, rect):
    x1, y1, x2, y2 = rect
    crop = image_np[y1:y2, x1:x2]

    if crop.size == 0:
        return

    h, w = crop.shape[:2]
    if h < DECODE_MIN_CROP_SIDE or w < DECODE_MIN_CROP_SIDE:
        return

    crops.append(crop.copy())


def extract_barcode_core_variants(crop_np):
    """
    Extract the bright printed barcode patch from inside a wider well crop.
    Flatbed scans often include a dark circular well rim around the label; that
    extra background makes libdmtx much slower and less reliable.
    """
    import cv2
    import numpy as np

    gray = normalize_decode_input(crop_np)
    if gray is None:
        return []

    h, w = gray.shape[:2]
    if h < DECODE_MIN_CROP_SIDE * 2 or w < DECODE_MIN_CROP_SIDE * 2:
        return []

    variants = []
    seen = set()

    def add_variant(image):
        image = normalize_decode_input(image)
        if image is None:
            return
        key = (
            image.shape,
            image.tobytes()[:96],
            image.tobytes()[-96:],
        )
        if key in seen:
            return
        seen.add(key)
        variants.append(image.copy())

    corrected = normalize_illumination(gray)
    sources = [gray]
    if corrected is not None:
        sources.append(corrected)

    def add_detail_core_variants(source):
        source = normalize_decode_input(source)
        if source is None:
            return

        detail = cv2.createCLAHE(
            clipLimit=3.2, tileGridSize=(4, 4)).apply(source)
        blur = cv2.GaussianBlur(detail, (3, 3), 0)
        edges = cv2.Canny(blur, 32, 96)
        dark_cutoff = float(np.percentile(detail, 38))
        dark_mask = (detail <= dark_cutoff).astype('uint8') * 255

        for mask in (edges, dark_mask):
            kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3))
            mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel,
                                    iterations=1)
            mask = cv2.dilate(mask, kernel, iterations=1)

            contours, _ = cv2.findContours(
                mask,
                cv2.RETR_EXTERNAL,
                cv2.CHAIN_APPROX_SIMPLE
            )

            candidates = []
            for contour in contours:
                x, y, bw, bh = cv2.boundingRect(contour)
                if bw < w * 0.12 or bh < h * 0.12:
                    continue
                if bw > w * 0.92 or bh > h * 0.92:
                    continue

                squareness = min(bw, bh) / max(bw, bh)
                if squareness < 0.42:
                    continue

                patch = detail[y:y + bh, x:x + bw]
                if patch.size == 0:
                    continue

                edge_density = float((edges[y:y + bh, x:x + bw] > 0).mean())
                contrast = float(patch.std())
                center_bias = 1 / (
                    1 + abs((x + bw / 2) - w / 2) / max(1, w)
                    + abs((y + bh / 2) - h / 2) / max(1, h)
                )
                score = (contrast + edge_density * 120) * squareness
                score *= center_bias
                candidates.append((score, x, y, bw, bh))

            for _, x, y, bw, bh in sorted(candidates, reverse=True)[:3]:
                cx = x + bw / 2
                cy = y + bh / 2
                for factor in (1.12, 1.32, 1.58):
                    side = max(bw, bh) * factor
                    x1, y1, x2, y2 = clamp_rect(
                        int(cx - side / 2),
                        int(cy - side / 2),
                        int(cx + side / 2),
                        int(cy + side / 2),
                        w,
                        h,
                    )
                    core = source[y1:y2, x1:x2]
                    if core.size:
                        add_variant(core)
                        for repaired in scanner_blur_repair_variants(core)[:4]:
                            add_variant(repaired)

    for source in sources:
        add_detail_core_variants(source)

        clahe = cv2.createCLAHE(
            clipLimit=2.6, tileGridSize=(4, 4)).apply(source)

        for percentile in (55, 62, 68, 74, 80, 86):
            cutoff = max(35, float(np.percentile(clahe, percentile)))
            mask = (clahe >= cutoff).astype('uint8') * 255
            kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (5, 5))
            mask = cv2.morphologyEx(
                mask, cv2.MORPH_CLOSE, kernel, iterations=1)
            mask = cv2.morphologyEx(
                mask, cv2.MORPH_OPEN, kernel, iterations=1)

            contours, _ = cv2.findContours(
                mask,
                cv2.RETR_EXTERNAL,
                cv2.CHAIN_APPROX_SIMPLE
            )

            candidates = []
            for contour in contours:
                x, y, bw, bh = cv2.boundingRect(contour)
                area = cv2.contourArea(contour)
                if bw < w * 0.14 or bh < h * 0.14:
                    continue
                if bw > w * 0.94 or bh > h * 0.94:
                    continue

                fill = area / max(1, bw * bh)
                squareness = min(bw, bh) / max(bw, bh)
                if fill < 0.16 or squareness < 0.36:
                    continue

                center_bias = 1 / (
                    1 + abs((x + bw / 2) - w / 2) / max(1, w)
                    + abs((y + bh / 2) - h / 2) / max(1, h)
                )
                candidates.append((area * fill * squareness * center_bias,
                                   contour, x, y, bw, bh))

            if not candidates:
                continue

            candidates = sorted(candidates, key=lambda item: item[0],
                                reverse=True)[:2]

            for _, contour, x, y, bw, bh in candidates:
                cx = x + bw / 2
                cy = y + bh / 2

                rect_pad_x = bw * 0.12
                rect_pad_y = bh * 0.12
                rx1, ry1, rx2, ry2 = clamp_rect(
                    int(x - rect_pad_x),
                    int(y - rect_pad_y),
                    int(x + bw + rect_pad_x),
                    int(y + bh + rect_pad_y),
                    w,
                    h,
                )

                side = max(bw, bh) * 1.26
                sx1, sy1, sx2, sy2 = clamp_rect(
                    int(cx - side / 2),
                    int(cy - side / 2),
                    int(cx + side / 2),
                    int(cy + side / 2),
                    w,
                    h,
                )

                for x1, y1, x2, y2 in (
                    (rx1, ry1, rx2, ry2),
                    (sx1, sy1, sx2, sy2),
                ):
                    core = source[y1:y2, x1:x2]
                    if core.size:
                        add_variant(core)

                rect = cv2.minAreaRect(contour)
                box = cv2.boxPoints(rect)
                warped = warp_quad(source, box)
                if warped is not None:
                    add_variant(warped)
                    normalized_warp = cv2.resize(
                        warped, (128, 128), interpolation=cv2.INTER_CUBIC)
                    add_variant(normalized_warp)
                    add_variant(cv2.copyMakeBorder(
                        normalized_warp,
                        24, 24, 24, 24,
                        cv2.BORDER_CONSTANT,
                        value=255,
                    ))

                perimeter = cv2.arcLength(contour, True)
                approx = cv2.approxPolyDP(contour, 0.06 * perimeter, True)
                if len(approx) == 4:
                    warped = warp_quad(
                        source,
                        approx.reshape(4, 2),
                        output_side=max(bw, bh) * 1.2,
                    )
                    if warped is not None:
                        add_variant(warped)
                        normalized_warp = cv2.resize(
                            warped, (128, 128), interpolation=cv2.INTER_CUBIC)
                        add_variant(normalized_warp)
                        add_variant(cv2.copyMakeBorder(
                            normalized_warp,
                            24, 24, 24, 24,
                            cv2.BORDER_CONSTANT,
                            value=255,
                        ))

    return variants


def crop_well_variants(plate_np, row_idx, col_idx, rows, cols, barcode_layout=None):
    ph, pw = plate_np.shape[:2]
    base_rect = get_barcode_rect(
        plate_np, row_idx, col_idx, rows, cols, barcode_layout)

    if barcode_layout:
        max_side = estimate_median_layout_spacing(
            barcode_layout, rows, cols) * 0.70
    else:
        geom = get_grid_geometry(plate_np, rows, cols)
        max_side = min(geom['cell_w'] * 0.96, geom['cell_h'] * 0.82)

    rects = [
        expand_rect_around_center(base_rect, pw, ph, factor, max_side)
        for factor in (0.72, 0.86, 1.0, 1.18, 1.42, 1.70)
    ]

    if not barcode_layout:
        geom = get_grid_geometry(plate_np, rows, cols)
        cell_w = geom['cell_w']
        cell_h = geom['cell_h']
        cx = geom['frame_x'] + (col_idx + 0.5) * cell_w
        cy = geom['frame_y'] + (row_idx + 0.5) * cell_h
        side = min(cell_w * 0.92, cell_h * 0.78)
        rects.append(clamp_rect(
            int(cx - side / 2),
            int(cy - side / 2),
            int(cx + side / 2),
            int(cy + side / 2),
            pw,
            ph,
        ))

    crops = []
    for rect in unique_rects(rects):
        append_guarded_crop(crops, plate_np, rect)

    return crops


def crop_barcode_variants_from_layout(image_np, row_idx, col_idx, rows, cols, layout):
    if (row_idx, col_idx) not in layout:
        return []

    max_h, max_w = image_np.shape[:2]
    base_rect = layout[(row_idx, col_idx)]
    spacing = estimate_median_layout_spacing(layout, rows, cols)
    max_side = spacing * 0.78

    # Try a slightly larger/context crop first. Some clear wells time out on a
    # tight crop but decode quickly once enough quiet zone/well context is
    # included, so this must be early in the normal decode path.
    rects = [
        expand_rect_around_center(base_rect, max_w, max_h, factor, max_side)
        for factor in (1.28, 0.80, 1.55, 0.94, 1.08, 1.86)
    ]

    x1, y1, x2, y2 = base_rect
    cx = (x1 + x2) / 2
    cy = (y1 + y2) / 2
    base_side = max(x2 - x1, y2 - y1)

    for factor in (1.10, 1.38):
        side = min(base_side * factor, max_side)
        shift = min(spacing * 0.14, side * 0.24)
        for dx, dy in (
            (-shift, 0),
            (shift, 0),
            (0, -shift),
            (0, shift),
            (-shift, -shift),
            (shift, -shift),
            (-shift, shift),
            (shift, shift),
        ):
            rects.append(clamp_rect(
                int(cx + dx - side / 2),
                int(cy + dy - side / 2),
                int(cx + dx + side / 2),
                int(cy + dy + side / 2),
                max_w,
                max_h,
            ))

    crops = []
    for rect in unique_rects(rects):
        append_guarded_crop(crops, image_np, rect)

    return crops


def crop_fast_grid_rect(image_np, layout, row_idx, col_idx, rows, cols):
    """
    dmscanlib-style fast path: a single crop derived directly from the
    detected grid layout, using the light context margin that already
    empirically works best as an opening attempt (see the 1.28 factor
    comment in crop_barcode_variants_from_layout). Plate/grid detection is
    already highly accurate once barcode-first layout succeeds (median
    snap distance ~10px on a multi-thousand-pixel scan), so most wells
    should decode on this one crop -- tried before the full multi-crop,
    multi-variant hedge, freeing crop-group budget for wells that actually
    need the broader search.
    """
    if (row_idx, col_idx) not in layout:
        return None

    max_h, max_w = image_np.shape[:2]
    base_rect = layout[(row_idx, col_idx)]
    spacing = estimate_median_layout_spacing(layout, rows, cols)
    max_side = spacing * 0.78

    rect = expand_rect_around_center(base_rect, max_w, max_h, 1.28, max_side)

    crops = []
    append_guarded_crop(crops, image_np, rect)
    return crops[0] if crops else None


def normalize_crop_variants(crops):
    normalized = []
    seen = set()

    def append_candidate(candidate):
        crop = normalize_decode_input(candidate)
        if crop is None:
            return False

        key = (
            crop.shape,
            crop.tobytes()[:96],
            crop.tobytes()[-96:],
        )
        if key in seen:
            return False

        seen.add(key)
        normalized.append(crop)
        return True

    source_crops = []
    for crop in crops:
        normalized_crop = normalize_decode_input(crop)
        if normalized_crop is not None:
            source_crops.append(normalized_crop)

    if not source_crops:
        return normalized

    for crop in source_crops:
        append_candidate(crop)
        if len(normalized) >= DECODE_MAX_VARIANTS_PER_WELL:
            return normalized

    for crop in source_crops:
        for candidate in extract_barcode_core_variants(crop):
            if append_candidate(candidate):
                if len(normalized) >= DECODE_MAX_VARIANTS_PER_WELL:
                    return normalized

    return normalized


def score_decode_variant(image_np):
    import cv2

    crop = normalize_decode_input(image_np)
    if crop is None:
        return -1.0

    h, w = crop.shape[:2]
    squareness = min(h, w) / max(h, w)
    contrast = float(crop.std())
    edges = cv2.Canny(crop, 40, 120)
    edge_density = float((edges > 0).mean())
    size_score = min(1.0, min(h, w) / 120.0)
    return (contrast * 0.65) + (edge_density * 140.0) + (
        squareness * 18.0) + (size_score * 8.0)


def prioritize_decode_variants(crops):
    """
    Keep the decode set broad but put crisp, square, high-detail crops first.
    """
    normalized = normalize_crop_variants(crops)
    original_count = min(len(crops), len(normalized))
    if len(normalized) <= original_count:
        return normalized

    # Keep only the first few proven source crops ahead of the ranked set.
    # Anchoring every source crop delayed rectified variants until the budget
    # was already exhausted on difficult wells.
    anchored_count = min(3, original_count)
    anchored = normalized[:anchored_count]
    ranked = sorted(
        normalized[anchored_count:],
        key=score_decode_variant,
        reverse=True,
    )
    return anchored + ranked[:DECODE_MAX_VARIANTS_PER_WELL - len(anchored)]


def decode_crop_variants(crops, label=None, diagnostics=None):
    started_at = time.monotonic()

    if diagnostics is not None:
        diagnostics.clear()
        diagnostics['label'] = label or 'well'
        diagnostics['inputCropCount'] = len(crops)

    if not crops:
        if diagnostics is not None:
            diagnostics['reason'] = 'no-valid-crops'
        if DECODE_TIMING_ENABLED:
            print(f'[TIMING] no valid crop variants for {label or "well"}')
        return None

    # --- Fast path: try raw/original crops before generating expensive
    # derived variants. Most clear-barcode wells decode here, skipping
    # the costly extract_barcode_core_variants pipeline entirely. ---
    raw_crops = []
    seen_raw = set()
    for crop in crops:
        normalized = normalize_decode_input(crop)
        if normalized is None:
            continue
        key = (
            normalized.shape,
            normalized.tobytes()[:96],
            normalized.tobytes()[-96:],
        )
        if key in seen_raw:
            continue
        seen_raw.add(key)
        raw_crops.append(normalized)

    # --- Raw-only pre-pass: a single, unprocessed libdmtx attempt on every
    # source crop rectangle, before spending any budget on preprocessing or
    # derived variants. Confirmed against a real failed well (H12) where
    # one of the plain source crops decoded instantly and reliably on its
    # own, but never got tried raw because only the first
    # DECODE_QUICK_PROBE_CROPS were fast-probed and the rest went straight
    # into the expensive derived-variant pipeline -- burying an easy answer
    # under unnecessary preprocessing until the well nearly timed out.
    # Cheap: one ~80ms-bounded attempt per crop, no preprocessing variants.
    for idx, crop in enumerate(raw_crops):
        elapsed = time.monotonic() - started_at
        if elapsed > DECODE_CROP_GROUP_SAFETY_CEILING_SECONDS:
            if diagnostics is not None:
                diagnostics['reason'] = 'safety-ceiling-exceeded'
            return None

        barcode = decode_raw_crop_once(crop)
        if barcode:
            if diagnostics is not None:
                diagnostics['decodedBy'] = 'raw-fast-pass'
            if DECODE_TIMING_ENABLED:
                print(
                    f'[TIMING] decoded {label or "well"} on raw crop {idx} '
                    f'in {time.monotonic() - started_at:.2f}s '
                    f'(raw-only pre-pass)'
                )
            return barcode

    for idx, crop in enumerate(raw_crops[:DECODE_QUICK_PROBE_CROPS]):
        elapsed = time.monotonic() - started_at
        if elapsed > DECODE_CROP_GROUP_SAFETY_CEILING_SECONDS:
            if diagnostics is not None:
                diagnostics['reason'] = 'safety-ceiling-exceeded'
            return None

        barcode = decode_well(
            crop,
            label=f'{label or "well"} raw crop {idx}',
            max_attempts=DECODE_QUICK_PROBE_MAX_ATTEMPTS,
            diagnostics=diagnostics,
        )
        if barcode:
            if DECODE_TIMING_ENABLED:
                print(
                    f'[TIMING] decoded {label or "well"} on raw crop {idx} '
                    f'in {time.monotonic() - started_at:.2f}s (fast path)'
                )
            return barcode

    # --- Slow path: expand to full derived variant set for harder wells. ---
    prepared_at = time.monotonic()
    crops = prioritize_decode_variants(crops)

    if diagnostics is not None:
        diagnostics['preparedCropCount'] = len(crops)

    if not crops:
        if diagnostics is not None:
            diagnostics['reason'] = 'no-valid-expanded-crops'
        if DECODE_TIMING_ENABLED:
            print(f'[TIMING] no valid expanded variants for {label or "well"}')
        return None

    if DECODE_TIMING_ENABLED:
        prep_elapsed = time.monotonic() - prepared_at
        if prep_elapsed > DECODE_SLOW_LOG_SECONDS:
            print(
                f'[TIMING] prepared {len(crops)} crop variants for '
                f'{label or "well"} in {prep_elapsed:.2f}s'
            )

    # The first source crops were already tested by the raw fast path. Skip
    # them here so the remaining budget reaches ranked rectified/thresholded
    # representations instead of decoding identical pixels again.
    # Every prepared crop variant gets tried with a FIXED attempt-count
    # budget, not one that shrinks based on how much wall-clock time
    # earlier crops happened to consume -- see DECODE_SLOW_PATH_MAX_ATTEMPTS
    # above for why. The safety ceiling below is a backstop against truly
    # pathological worst cases, not the primary way this loop ends; under
    # normal conditions every one of the (up to 48) prepared crops gets its
    # guaranteed full attempt count regardless of contention.
    prepared_start = min(DECODE_QUICK_PROBE_CROPS, len(crops))
    group_budget_exhausted = False
    for idx, crop in enumerate(crops[prepared_start:], start=prepared_start):
        elapsed = time.monotonic() - started_at
        if elapsed > DECODE_CROP_GROUP_SAFETY_CEILING_SECONDS:
            if DECODE_TIMING_ENABLED:
                print(
                    f'[TIMING] crop group safety ceiling hit before dmtx '
                    f'for {label or "well"} at crop {idx}'
                )
            group_budget_exhausted = True
            break

        barcode = decode_well(
            crop,
            label=f'{label or "well"} crop {idx}',
            max_attempts=DECODE_SLOW_PATH_MAX_ATTEMPTS,
            diagnostics=diagnostics,
        )
        if barcode:
            if DECODE_TIMING_ENABLED:
                print(
                    f'[TIMING] decoded {label or "well"} with dmtx '
                    f'crop {idx} in {time.monotonic() - started_at:.2f}s'
                )
            return barcode

    elapsed = time.monotonic() - started_at
    if DECODE_TIMING_ENABLED:
        print(
            f'[TIMING] failed {label or "well"} across {len(crops)} crops '
            f'in {elapsed:.2f}s'
        )

    # libdmtx exhausted every crop variant for this well (whether by running
    # out of variants or out of crop-group budget). Give zxing-cpp a single,
    # separately-budgeted sweep over the same variants before giving up —
    # this runs at most once per well, so it never taxes the per-crop
    # budgets that pace how many variants dmtx gets to try.
    zxing_text = decode_with_zxing(
        crops, DECODE_ZXING_BUDGET_SECONDS, label=label,
        diagnostics=diagnostics)
    if zxing_text:
        if diagnostics is not None:
            diagnostics['decodedBy'] = 'zxing'
        print(
            f'[RESCUE] {label or "well"} decoded by zxing-cpp after dmtx '
            f'exhausted all crop variants '
            f'({time.monotonic() - started_at:.2f}s total)'
        )
        return zxing_text

    if diagnostics is not None:
        diagnostics.setdefault(
            'reason',
            'crop-group-budget-exhausted'
            if group_budget_exhausted else 'no-datamatrix-result')
        diagnostics['elapsedSeconds'] = round(
            time.monotonic() - started_at, 3)
    return None


# ── Main scan worker ───────────────────────────────────────────────────────────
# ── Barcode-first multi-plate detection ───────────────────────────────────────

def detect_barcode_candidates_global(full_img, rows, cols):
    """
    Detect DataMatrix-like square candidates across the entire scanner image.
    This does not depend on finding the outer plate contour first.
    """
    import cv2
    import numpy as np

    ih, iw = full_img.shape
    target = rows * cols
    blur = cv2.GaussianBlur(full_img, (3, 3), 0)

    best = []
    percentiles = (
        99.5, 99.2, 99.0, 98.7, 98.4,
        98.0, 97.5, 97.0, 96.5, 96.0, 95.0
    )

    for percentile in percentiles:
        cutoff = max(55, float(np.percentile(blur, percentile)))
        mask = (blur > cutoff).astype('uint8') * 255

        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (5, 5))
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, kernel, iterations=1)

        contours, _ = cv2.findContours(
            mask,
            cv2.RETR_EXTERNAL,
            cv2.CHAIN_APPROX_SIMPLE
        )

        current = []

        for contour in contours:
            x, y, w, h = cv2.boundingRect(contour)
            area = cv2.contourArea(contour)

            if w < 12 or h < 12:
                continue

            if w > iw * 0.10 or h > ih * 0.10:
                continue

            squareness = min(w, h) / max(w, h)
            if squareness < 0.45:
                continue

            fill = area / max(1, w * h)
            if fill < 0.10:
                continue

            if region_looks_like_glare(full_img, x, y, w, h):
                continue

            cx = x + w / 2
            cy = y + h / 2
            score = area * fill * squareness

            current.append({
                'rect': (x, y, w, h),
                'center': (cx, cy),
                'score': score,
            })

        if not best:
            best = current
        elif len(best) < target and len(current) > len(best):
            best = current
        elif len(current) >= target:
            best = current
            break

    best = sorted(best, key=lambda item: item['score'], reverse=True)

    print(f'[DEBUG] Global barcode candidates found: {len(best)}')

    return best


def cluster_barcode_candidates(candidates, rows, cols):
    """
    Group nearby barcode candidates so the strongest single plate can be
    isolated from stray detections elsewhere on the scanner bed.
    """
    import numpy as np

    target = rows * cols

    if not candidates:
        return []

    centers = np.array(
        [candidate['center'] for candidate in candidates],
        dtype=np.float32
    )

    n = len(centers)

    if n == 1:
        return [candidates]

    nearest_distances = []

    for i in range(n):
        distances = np.sqrt(((centers - centers[i]) ** 2).sum(axis=1))
        distances[i] = np.inf
        nearest_distances.append(float(np.min(distances)))

    valid_distances = [
        d for d in nearest_distances
        if np.isfinite(d)
    ]

    if not valid_distances:
        return []

    median_nn = float(np.median(valid_distances))
    link_distance = max(35.0, median_nn * 3.2)

    print(
        f'[DEBUG] Barcode clustering median NN={median_nn:.1f}, '
        f'link distance={link_distance:.1f}'
    )

    parent = list(range(n))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a, b):
        root_a = find(a)
        root_b = find(b)

        if root_a != root_b:
            parent[root_b] = root_a

    for i in range(n):
        for j in range(i + 1, n):
            distance = float(np.linalg.norm(centers[i] - centers[j]))

            if distance <= link_distance:
                union(i, j)

    groups = {}

    for i, candidate in enumerate(candidates):
        root = find(i)
        groups.setdefault(root, []).append(candidate)

    min_cluster_size = max(12, int(target * 0.35))

    clusters = [
        group for group in groups.values()
        if len(group) >= min_cluster_size
    ]

    clusters.sort(
        key=lambda group: (
            sum(c['center'][1] for c in group) / len(group),
            sum(c['center'][0] for c in group) / len(group),
        )
    )

    print(f'[DEBUG] Barcode clusters found: {[len(c) for c in clusters]}')

    return clusters


def get_rect_center(rect):
    x1, y1, x2, y2 = rect
    return ((x1 + x2) / 2, (y1 + y2) / 2)


def estimate_median_layout_spacing(layout, rows, cols):
    """
    Estimate barcode-to-barcode spacing from the detected layout.
    Used to decide how far outside the grid to look for the A1 notch.
    """
    import numpy as np

    centers = {}

    for key, rect in layout.items():
        centers[key] = get_rect_center(rect)

    distances = []

    for r in range(rows):
        for c in range(cols):
            if (r, c) not in centers:
                continue

            cx, cy = centers[(r, c)]

            if (r, c + 1) in centers:
                nx, ny = centers[(r, c + 1)]
                distances.append(((nx - cx) ** 2 + (ny - cy) ** 2) ** 0.5)

            if (r + 1, c) in centers:
                nx, ny = centers[(r + 1, c)]
                distances.append(((nx - cx) ** 2 + (ny - cy) ** 2) ** 0.5)

    if not distances:
        return 60

    return max(30, float(np.median(distances)))


def sample_mean_near_point(image_np, cx, cy, size):
    """
    Sample a square region around a point and return mean brightness.
    Higher mean usually means more scanner background is visible.
    For the A1 notch, this should often be brighter than the other corners.
    """
    import numpy as np

    h, w = image_np.shape

    half = int(size / 2)

    x1 = max(0, int(cx - half))
    y1 = max(0, int(cy - half))
    x2 = min(w, int(cx + half))
    y2 = min(h, int(cy + half))

    patch = image_np[y1:y2, x1:x2]

    if patch.size == 0:
        return -1

    mean_value = float(patch.mean())

    # Extra score for very bright pixels.
    bright_fraction = float((patch > 200).mean())

    return mean_value + bright_fraction * 40


def normalize_vector(vector):
    import numpy as np

    norm = float(np.linalg.norm(vector))
    if norm <= 1e-6:
        return None
    return vector / norm


def extract_oriented_corner_patch(image_np, layout, corner_name,
                                  required_corners, rows, cols):
    """
    Return a normalized view of a physical plate corner.

    The patch is oriented so the physical outside corner is at top-left and
    the grid interior extends right/down. This makes the molded A1 diagonal
    marker appear in the same place regardless of how the plate is rotated on
    the scanner bed.
    """
    import cv2
    import numpy as np

    tl = np.array(get_rect_center(layout[(0, 0)]), dtype=np.float32)
    tr = np.array(get_rect_center(layout[(0, cols - 1)]), dtype=np.float32)
    bl = np.array(get_rect_center(layout[(rows - 1, 0)]), dtype=np.float32)

    col_axis = normalize_vector(tr - tl)
    row_axis = normalize_vector(bl - tl)

    if col_axis is None or row_axis is None:
        return None

    corner_center = np.array(
        get_rect_center(layout[required_corners[corner_name]]),
        dtype=np.float32
    )

    if corner_name == 'TL':
        inward_x, inward_y = col_axis, row_axis
    elif corner_name == 'TR':
        inward_x, inward_y = -col_axis, row_axis
    elif corner_name == 'BL':
        inward_x, inward_y = col_axis, -row_axis
    else:
        inward_x, inward_y = -col_axis, -row_axis

    spacing = estimate_median_layout_spacing(layout, rows, cols)
    patch_size = 640
    local_min = -2.8 * spacing
    local_max = 2.8 * spacing
    step = (local_max - local_min) / patch_size
    source_origin = corner_center + local_min * inward_x + local_min * inward_y

    transform = np.array(
        [
            [
                inward_x[0] * step,
                inward_y[0] * step,
                source_origin[0],
            ],
            [
                inward_x[1] * step,
                inward_y[1] * step,
                source_origin[1],
            ],
        ],
        dtype=np.float32
    )

    return cv2.warpAffine(
        image_np,
        transform,
        (patch_size, patch_size),
        flags=cv2.INTER_LINEAR + cv2.WARP_INVERSE_MAP,
        borderMode=cv2.BORDER_REPLICATE
    )


def sample_line_stats(image_np, x1, y1, x2, y2):
    import numpy as np

    length = float(((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5)
    if length <= 1:
        return 255.0, 0.0

    sample_count = max(10, int(length))
    xs = np.linspace(x1, x2, sample_count)
    ys = np.linspace(y1, y2, sample_count)
    normal_x = -(y2 - y1) / length
    normal_y = (x2 - x1) / length

    def values(offset):
        xi = np.clip(
            (xs + normal_x * offset).astype(np.int32),
            0,
            image_np.shape[1] - 1
        )
        yi = np.clip(
            (ys + normal_y * offset).astype(np.int32),
            0,
            image_np.shape[0] - 1
        )
        return image_np[yi, xi].astype(float)

    center = values(0)
    side_a = values(10)
    side_b = values(-10)
    far_a = values(22)
    far_b = values(-22)
    contrast = max(
        abs(float(side_a.mean()) - float(side_b.mean())),
        abs(float(far_a.mean()) - float(far_b.mean()))
    )

    return float(center.mean()), float(contrast)


def score_a1_corner_marker(corner_patch):
    """
    Score the molded diagonal A1 marker in a normalized corner patch.

    The marker is a solid dark negative-slope diagonal in a specific band of
    the corner pocket. Barcode texture and ordinary wall shadows are rejected
    by location, line direction, and contrast across the line.
    """
    import cv2
    import numpy as np

    if corner_patch is None or corner_patch.size == 0:
        return 0.0, []

    roi = corner_patch[80:360, 60:340]
    if roi.size == 0:
        return 0.0, []

    enhanced = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(6, 6)).apply(roi)
    blurred = cv2.GaussianBlur(enhanced, (3, 3), 0)
    edges = cv2.Canny(blurred, 12, 45)
    lines = cv2.HoughLinesP(
        edges,
        1,
        np.pi / 180,
        threshold=18,
        minLineLength=45,
        maxLineGap=16
    )

    best_score = 0.0
    scored_lines = []

    if lines is None:
        return best_score, scored_lines

    # OpenCV versions return Hough lines as either (N, 1, 4) or (N, 4).
    # Normalize both forms before unpacking the endpoints.
    for line in lines.reshape(-1, 4):
        x1, y1, x2, y2 = [float(value) for value in line]
        dx = x2 - x1
        dy = y2 - y1

        if abs(dx) < 1:
            continue

        slope = dy / dx
        length = float((dx ** 2 + dy ** 2) ** 0.5)
        angle = abs(float(np.degrees(np.arctan2(dy, dx))))
        angle = min(angle, 180.0 - angle)
        mid_x = (x1 + x2) / 2
        mid_y = (y1 + y2) / 2
        diagonal_band = mid_x + mid_y

        if not (
            slope < -0.35
            and 25 <= angle <= 65
            and 115 <= mid_x <= 230
            and 125 <= mid_y <= 235
            and 285 <= diagonal_band <= 385
        ):
            continue

        line_mean, line_contrast = sample_line_stats(
            roi,
            int(x1),
            int(y1),
            int(x2),
            int(y2)
        )
        score = (
            length
            * max(0.0, line_contrast - 8.0)
            / 40.0
            * (1.2 if line_mean < 45 else 0.8)
        )

        if score > best_score:
            best_score = float(score)

        scored_lines.append({
            'score': float(score),
            'length': float(length),
            'mean': float(line_mean),
            'contrast': float(line_contrast),
            'midpoint': (float(mid_x), float(mid_y)),
            'band': float(diagonal_band),
        })

    scored_lines = sorted(
        scored_lines,
        key=lambda item: item['score'],
        reverse=True
    )[:5]

    return best_score, scored_lines


def detect_a1_corner_from_notch(image_np, layout, rows, cols):
    """
    Detect which corner of the detected barcode grid is A1 by looking for
    the physical notch near the outside of the plate.

    Returns one of:
        'TL', 'TR', 'BL', 'BR'
    """
    import numpy as np

    required_corners = {
        'TL': (0, 0),
        'TR': (0, cols - 1),
        'BL': (rows - 1, 0),
        'BR': (rows - 1, cols - 1),
    }

    for corner_name, key in required_corners.items():
        if key not in layout:
            print(
                f'[DEBUG] Cannot detect A1 notch; missing {corner_name} corner')
            return 'TL'

    all_centers = np.array(
        [get_rect_center(rect) for rect in layout.values()],
        dtype=np.float32
    )

    grid_center = all_centers.mean(axis=0)
    spacing = estimate_median_layout_spacing(layout, rows, cols)

    marker_scores = {}
    marker_details = {}
    for corner_name in required_corners:
        patch = extract_oriented_corner_patch(
            image_np,
            layout,
            corner_name,
            required_corners,
            rows,
            cols
        )
        score, details = score_a1_corner_marker(patch)
        marker_scores[corner_name] = float(score)
        marker_details[corner_name] = details

    marker_values = sorted(marker_scores.values(), reverse=True)
    marker_margin = (
        marker_values[0] - marker_values[1]
        if len(marker_values) >= 2
        else marker_values[0] if marker_values else 0
    )
    marker_corner = max(marker_scores, key=marker_scores.get)
    strong_marker_threshold = 35

    print(f'[DEBUG] A1 corner marker scores: {marker_scores}')
    print(f'[DEBUG] A1 corner marker details: {marker_details}')

    if (marker_scores[marker_corner] >= strong_marker_threshold
            and marker_margin >= 10):
        print(
            f'[DEBUG] A1 marker detected at: {marker_corner} '
            f'(margin={marker_margin:.2f})'
        )
        return marker_corner

    # The margin check above can fail even when the *right* corner is
    # obvious, if two corners are both clearly real (a physical plate
    # notch can throw a partial reflection/shadow onto the corner next to
    # it) but close to each other in score -- e.g. BL=111.7, BR=110.7 vs.
    # TL=0.1, TR=3.6. Discarding that signal entirely and falling back to
    # a same-weight vote across all four corners lets the two corners the
    # marker test already ruled out win on background noise alone (see the
    # H11/H12 misregistration this was traced to: a ~1-point BL/BR gap
    # fell through to a fallback where all four scores were within 1% of
    # each other, and TL won despite scoring near zero on the primary
    # test). When multiple corners clear the strong-signal floor, restrict
    # the fallback vote to just those corners instead of all four.
    strong_candidates = [
        corner for corner, score in marker_scores.items()
        if score >= strong_marker_threshold
    ]

    scores = {}
    score_details = {}

    for corner_name, key in required_corners.items():
        corner_center = np.array(
            get_rect_center(layout[key]),
            dtype=np.float32
        )

        outward = corner_center - grid_center
        norm = float(np.linalg.norm(outward))

        if norm <= 1:
            scores[corner_name] = -1
            continue

        outward = outward / norm

        # A1 is marked by the physical plate corner, not the barcode itself.
        # Sample several distances away from the barcode grid so scanner lid
        # shadows/background gradients do not dominate a single point.
        corner_scores = []
        for offset_scale in (0.85, 1.2, 1.8, 2.5, 3.2, 4.0):
            sample_point = corner_center + outward * spacing * offset_scale

            for size_scale in (0.9, 1.4, 2.0, 2.8):
                corner_scores.append(sample_mean_near_point(
                    image_np,
                    sample_point[0],
                    sample_point[1],
                    spacing * size_scale
                ))

        valid_scores = [score for score in corner_scores if score >= 0]
        if not valid_scores:
            scores[corner_name] = -1
            score_details[corner_name] = []
            continue

        top_scores = sorted(valid_scores, reverse=True)[:3]
        scores[corner_name] = float(np.mean(top_scores))
        score_details[corner_name] = [float(score) for score in top_scores]

    print(f'[DEBUG] A1 notch corner scores: {scores}')
    print(f'[DEBUG] A1 notch top sample scores: {score_details}')

    if len(strong_candidates) >= 2:
        restricted_scores = {
            corner: scores[corner] for corner in strong_candidates
        }
        a1_corner = max(restricted_scores, key=restricted_scores.get)
        print(
            f'[DEBUG] A1 markers ambiguous among {strong_candidates} '
            f'(margin={marker_margin:.2f}); disambiguated via notch '
            f'scores to: {a1_corner}'
        )
        return a1_corner

    a1_corner = max(scores, key=scores.get)
    print(f'[DEBUG] A1 notch fallback detected at: {a1_corner}')

    return a1_corner


def remap_layout_to_a1(layout, rows, cols, a1_corner):
    """
    Remap the detected layout so that the notch corner becomes A1.

    The raw barcode-first layout is assigned based on image geometry.
    This function converts it into biological plate orientation:
        final (0,0) = A1
    """
    remapped = {}

    for final_r in range(rows):
        for final_c in range(cols):

            if a1_corner == 'TL':
                raw_key = (final_r, final_c)

            elif a1_corner == 'TR':
                raw_key = (final_r, cols - 1 - final_c)

            elif a1_corner == 'BL':
                raw_key = (rows - 1 - final_r, final_c)

            elif a1_corner == 'BR':
                raw_key = (rows - 1 - final_r, cols - 1 - final_c)

            else:
                raw_key = (final_r, final_c)

            if raw_key in layout:
                remapped[(final_r, final_c)] = layout[raw_key]

    print(
        f'[DEBUG] Layout remapped using A1 corner {a1_corner}; '
        f'{len(remapped)} wells mapped'
    )

    return remapped


def repair_uniform_positions(positions):
    """
    Correct a single compressed step in an otherwise uniformly spaced,
    sorted sequence of row/column positions. See the caller in
    build_layout_from_barcode_cluster for why this exists: SBS microplates
    have a fixed, physically uniform well pitch, so a step far smaller
    than the rest can only be a grouping artifact from a missing
    candidate, never a real gap.
    """
    import numpy as np

    if len(positions) < 3:
        return positions

    original_deltas = [
        positions[i + 1] - positions[i] for i in range(len(positions) - 1)
    ]
    median_delta = float(np.median(original_deltas))
    if median_delta <= 0:
        return positions

    repaired = [positions[0]]
    for i in range(1, len(positions)):
        step = positions[i] - repaired[-1]
        if step < median_delta * 0.6:
            repaired.append(repaired[-1] + median_delta)
        else:
            repaired.append(positions[i])

    return repaired


def find_profile_peaks(profile, k, min_distance):
    """
    Greedy peak-picking with non-max suppression: take the largest
    remaining value, zero out its neighborhood, repeat until k peaks are
    found. Ported from FrankBaseScan/baseScan-master/read_barcodes.py
    (find_peaks_nms) -- a robotic camera-rig scanner for the same 96-well
    plate format, used here as an alternate grid-location signal (see
    estimate_grid_positions_from_brightness).
    """
    import numpy as np

    profile = profile.copy()
    peaks = []
    for _ in range(k):
        i = int(np.argmax(profile))
        if profile[i] <= 0:
            break
        peaks.append(i)
        lo, hi = max(0, i - min_distance), min(len(profile), i + min_distance)
        profile[lo:hi] = -1
    return sorted(peaks)


def estimate_grid_positions_from_brightness(
        image_np, mean, main_axis, secondary_axis, u, v, rows, cols):
    """
    Locate the rows x cols well grid via row/column brightness
    projections along the plate's own (possibly rotated) axes, instead of
    matching individually detected barcode candidates to grid cells.
    Ported from baseScan's find_grid_centers (see find_profile_peaks
    docstring): wells are reliably brighter than the dark background
    between them, so heavily blurring the image (washing out barcode
    texture but keeping the coarser well-vs-gap structure) and summing
    brightness per row/column produces one clean peak per row and column.

    This has no dependency on any single barcode candidate being detected
    correctly -- it can't have a "missing candidate" or "merged
    candidate" failure mode, unlike the per-candidate matching this is
    used as a cross-check against (every grid-layout bug fixed earlier
    this session traced back to exactly that per-candidate matching).

    Two things the direct port needed, discovered by actually inspecting
    the profiles on real scans rather than trusting the math on paper:
    1. The whole-image profile is dominated by the plate's own bright
       outer frame/border, which is sharper and taller than any well and
       eats peak-picker "slots" that should go to well rows/columns.
       Cropping to the plate's already-known interior extent (from the
       candidate centers, `u`/`v`) before profiling fixes this.
    2. Even then, this doesn't always produce a clean uniform-pitch grid
       on every scan (illumination isn't perfectly even) -- so the result
       is rejected (return None) unless every consecutive peak gap is
       within 1.8x of every other, and the caller falls back to candidate
       clustering when that happens. Verified against 4 real scans: 2
       passed with clean uniform spacing, 2 were correctly rejected
       rather than silently returning a bad grid.

    Returns (row_positions, col_positions) as (v, u) offsets from `mean`
    -- the same coordinate system build_layout_from_barcode_cluster's
    candidate-based u/v values use -- or None if a full, uniformly-spaced
    grid of peaks could not be found.
    """
    import cv2
    import numpy as np

    h, w = image_np.shape[:2]
    mean = np.asarray(mean, dtype=np.float64)
    main_axis = np.asarray(main_axis, dtype=np.float64)
    secondary_axis = np.asarray(secondary_axis, dtype=np.float64)

    # Build the affine transform directly from main_axis/secondary_axis so
    # the warped image's x-axis is exactly `u` and y-axis is exactly `v`
    # -- rather than deriving a rotation angle separately and risking a
    # sign/orientation mismatch with the axes the caller already computed.
    # `mean` is a fixed point of this transform (output == input there).
    basis = np.array([main_axis, secondary_axis], dtype=np.float64)
    translation = mean - basis @ mean
    warp_matrix = np.hstack(
        [basis, translation.reshape(2, 1)]).astype(np.float32)
    warped = cv2.warpAffine(image_np, warp_matrix, (w, h), borderValue=0)

    # Crop to the plate's known interior (from the candidate spread),
    # excluding the bright outer frame that otherwise dominates the
    # profile. Margin is generous on purpose -- too tight risks clipping
    # real edge wells, and 10-30px all produced identical clean results
    # in testing on a ~1100x799 detection image.
    margin = 20
    u_lo = max(0, int(mean[0] + u.min() - margin))
    v_lo = max(0, int(mean[1] + v.min() - margin))
    u_hi = min(w, int(mean[0] + u.max() + margin))
    v_hi = min(h, int(mean[1] + v.max() + margin))
    cropped = warped[v_lo:v_hi, u_lo:u_hi]
    ch, cw = cropped.shape[:2]
    if ch < rows * 4 or cw < cols * 4:
        return None

    blurred = cv2.GaussianBlur(cropped.astype(np.float64), (31, 31), 0)
    col_profile = blurred.sum(axis=0)
    row_profile = blurred.sum(axis=1)

    col_min_distance = max(1, int(cw / cols * 0.6))
    row_min_distance = max(1, int(ch / rows * 0.6))

    col_peaks = find_profile_peaks(col_profile, cols, col_min_distance)
    row_peaks = find_profile_peaks(row_profile, rows, row_min_distance)

    if len(col_peaks) != cols or len(row_peaks) != rows:
        return None

    col_diffs = np.diff(col_peaks)
    row_diffs = np.diff(row_peaks)
    if min(col_diffs) <= 0 or min(row_diffs) <= 0:
        return None
    if max(col_diffs) / min(col_diffs) > 1.8:
        return None
    if max(row_diffs) / min(row_diffs) > 1.8:
        return None

    col_positions = [float(p + u_lo) - float(mean[0]) for p in col_peaks]
    row_positions = [float(p + v_lo) - float(mean[1]) for p in row_peaks]

    return row_positions, col_positions


def build_layout_from_barcode_cluster(cluster, image_np, rows, cols, plate_index=0):
    """
    Convert one barcode cluster into an 8 x 12 style grid layout.

    Returns:
        {
            'plateIndex': int,
            'layout': {
                (row_idx, col_idx): (x1, y1, x2, y2)
            }
        }
    """
    import numpy as np

    target = rows * cols

    if len(cluster) < max(12, int(target * 0.35)):
        return None

    cluster = sorted(
        cluster,
        key=lambda item: item['score'],
        reverse=True
    )

    # Keep expected number of wells plus some extras.
    cluster = cluster[:max(target, min(len(cluster), target + 30))]

    centers = np.array(
        [candidate['center'] for candidate in cluster],
        dtype=np.float32
    )

    mean = centers.mean(axis=0)
    centered = centers - mean

    cov = np.cov(centered.T)
    eigvals, eigvecs = np.linalg.eigh(cov)

    main_axis = eigvecs[:, np.argmax(eigvals)]
    secondary_axis = np.array(
        [-main_axis[1], main_axis[0]],
        dtype=np.float32
    )

    u = centered @ main_axis
    v = centered @ secondary_axis

    # Make sure the long direction is treated as the column direction.
    if np.ptp(v) > np.ptp(u):
        main_axis, secondary_axis = secondary_axis, main_axis
        u = centered @ main_axis
        v = centered @ secondary_axis

    # Stabilize direction so rows/columns are not randomly flipped.
    if main_axis[0] < 0:
        main_axis = -main_axis
        u = -u

    if secondary_axis[1] < 0:
        secondary_axis = -secondary_axis
        v = -v

    sides = [
        max(candidate['rect'][2], candidate['rect'][3])
        for candidate in cluster
    ]

    median_side = max(18, float(np.median(sides)))
    crop_side = int(median_side * 1.28)

    # A candidate significantly larger than the typical detected barcode is
    # usually two adjacent barcodes merged into one contour during global
    # candidate detection, not one real barcode -- its center sits at the
    # midpoint between two different wells, not at either well's true
    # position. Letting a cell snap to one drags that cell's position
    # toward its neighbor's territory (confirmed against a real scan: a
    # 44px-wide merged blob among ~17px neighbors pulled one well's
    # snapped center to within 12px of the next well over, well inside
    # that well's own crop, causing both to decode the same barcode).
    # Exclude oversized candidates from snap-eligibility entirely so an
    # affected cell falls through to its extrapolated position instead,
    # which the plate's own uniform pitch (verified above) places
    # correctly.
    oversized_candidates = {
        idx for idx, candidate in enumerate(cluster)
        if max(candidate['rect'][2], candidate['rect'][3]) > median_side * 1.8
    }

    max_h, max_w = image_np.shape

    layout = {}

    # Prefer locating the grid via row/column brightness projections (see
    # estimate_grid_positions_from_brightness) over grouping candidate
    # detections by sorted position -- the latter is what every grid-
    # layout bug fixed this session traced back to, since it depends on
    # each of the 96 barcodes being individually and correctly detected.
    # The projection approach can't have that failure mode. It only
    # replaces the candidate-grouping result when it produces a full,
    # uniformly-spaced set of peaks (verified against real scans this
    # isn't always -- it correctly declines rather than guess when it
    # can't confirm a clean grid), so this can only add robustness, never
    # remove it.
    projection_positions = estimate_grid_positions_from_brightness(
        image_np, mean, main_axis, secondary_axis, u, v, rows, cols)

    if projection_positions is not None:
        row_positions, col_positions = projection_positions
        print(
            f'[DEBUG] Plate {plate_index + 1}: grid located via '
            f'brightness projection'
        )
    else:
        row_groups = np.array_split(np.argsort(v), rows)
        col_groups = np.array_split(np.argsort(u), cols)

        row_positions = [
            float(np.median(v[indices]))
            for indices in row_groups
            if len(indices)
        ]
        col_positions = [
            float(np.median(u[indices]))
            for indices in col_groups
            if len(indices)
        ]

    if len(row_positions) != rows or len(col_positions) != cols:
        print(
            f'[DEBUG] Plate {plate_index + 1}: layout rejected; '
            f'could not estimate full {rows}x{cols} grid'
        )
        return None

    # SBS microplates have a fixed, uniform center-to-center well spacing
    # (9mm on this format), so every column-to-column and row-to-row step
    # should be equal. The equal-COUNT grouping above (splitting candidates
    # into `cols`/`rows` chunks by sorted order) can shift a boundary and
    # compress one step far below the rest when a well's barcode wasn't
    # detected -- confirmed against a real scan where a missing candidate
    # compressed one column gap to about a third of the plate's actual
    # pitch, landing two wells' predicted centers on top of each other and
    # causing both to decode the same neighboring barcode. Repair any such
    # compressed step using the plate's own measured (uniform) pitch
    # before it reaches per-cell placement.
    row_positions = repair_uniform_positions(row_positions)
    col_positions = repair_uniform_positions(col_positions)

    assigned_candidates = set()
    snap_distances = []
    expected_col_spacing = (
        float(np.median(np.diff(sorted(col_positions)))) if cols > 1 else 0
    )
    expected_row_spacing = (
        float(np.median(np.diff(sorted(row_positions)))) if rows > 1 else 0
    )
    max_snap_distance = max(
        median_side * 2.2,
        expected_col_spacing * 0.42 if expected_col_spacing else 0,
        expected_row_spacing * 0.42 if expected_row_spacing else 0,
    )
    # A cell with no matching detected candidate gets a purely extrapolated
    # rect (see the `else` branch below). Unlike the snapped branch, that
    # rect has nothing tying its size to reality, so if the global
    # crop_side estimate runs a bit large for this particular region, an
    # extrapolated cell can grow large enough to swallow a neighboring
    # well's entire crop -- confirmed against a real scan where this
    # produced a 188px fallback cell next to a normal 73px neighbor,
    # causing both wells to decode the same barcode and get rejected as
    # duplicates. Cap an extrapolated cell's side at the local grid pitch
    # so it can never reach past its own cell into a neighbor's.
    max_unsnapped_side = min(
        crop_side,
        expected_col_spacing * 0.92 if expected_col_spacing else crop_side,
        expected_row_spacing * 0.92 if expected_row_spacing else crop_side,
    )

    predicted_positions = {}
    for row_idx, row_v in enumerate(row_positions):
        for col_idx, col_u in enumerate(col_positions):
            predicted_positions[(row_idx, col_idx)] = (
                mean + col_u * main_axis + row_v * secondary_axis
            )

    # Assign candidates to cells by GLOBAL best fit, not by raster order.
    # The previous approach let each cell grab its own nearest *unclaimed*
    # candidate as it was visited in row-major order -- so when an earlier
    # cell's true candidate was missing, it could greedily settle for a
    # mediocre-but-in-range candidate that actually belonged to a cell
    # visited later, starving that later cell of its own good match
    # (confirmed against a real scan: a candidate only 3.2px from one
    # cell's predicted position was stolen by an earlier cell 30px away,
    # because the earlier cell happened to be processed first). Building
    # every valid (cell, candidate) pairing up front and assigning in order
    # of increasing distance means a near-perfect match is always claimed
    # before a mediocre one gets the chance to take it.
    candidate_pairs = []
    for cell_key, predicted in predicted_positions.items():
        for candidate_idx, candidate_center in enumerate(centers):
            if candidate_idx in oversized_candidates:
                continue
            distance = float(np.linalg.norm(candidate_center - predicted))
            if distance <= max_snap_distance:
                candidate_pairs.append((distance, cell_key, candidate_idx))

    candidate_pairs.sort(key=lambda item: item[0])

    cell_assignments = {}
    for distance, cell_key, candidate_idx in candidate_pairs:
        if cell_key in cell_assignments:
            continue
        if candidate_idx in assigned_candidates:
            continue
        cell_assignments[cell_key] = (candidate_idx, distance)
        assigned_candidates.add(candidate_idx)

    for row_idx, row_v in enumerate(row_positions):
        for col_idx, col_u in enumerate(col_positions):
            cell_key = (row_idx, col_idx)
            predicted = predicted_positions[cell_key]
            assignment = cell_assignments.get(cell_key)

            if assignment is not None:
                nearest_idx, nearest_distance = assignment
                snap_distances.append(nearest_distance)
                cx, cy = centers[nearest_idx]
                rx, ry, rw, rh = cluster[nearest_idx]['rect']
                snapped_side = max(crop_side, int(max(rw, rh) * 1.35))
                # A candidate's own rect can be anomalously large -- e.g.
                # two adjacent barcodes merged into one bounding box during
                # global detection -- and max_snap_distance scales off the
                # same median_side estimate, so its 1.55x cap alone doesn't
                # reliably stop that from producing an oversized cell.
                # Never let a snapped cell exceed the local grid pitch
                # either, for the same reason as the unsnapped cap above:
                # a cell that size will overlap its neighbor regardless of
                # why it got that size.
                side = min(
                    snapped_side,
                    int(max_snap_distance * 1.55),
                    int(max_unsnapped_side),
                )
            else:
                cx, cy = predicted
                side = max_unsnapped_side

            x1 = int(cx - side / 2)
            y1 = int(cy - side / 2)
            x2 = int(cx + side / 2)
            y2 = int(cy + side / 2)

            layout[cell_key] = clamp_rect(
                x1,
                y1,
                x2,
                y2,
                max_w,
                max_h
            )

    if snap_distances:
        print(
            f'[DEBUG] Plate {plate_index + 1}: snapped '
            f'{len(snap_distances)} grid cells to detected barcode centers; '
            f'median snap distance={float(np.median(snap_distances)):.1f}'
        )

    if len(layout) < int(target * 0.65):
        print(
            f'[DEBUG] Plate {plate_index + 1}: layout rejected; '
            f'only {len(layout)} wells mapped'
        )
        return None

    # Detect the physical A1 notch and remap the grid so final (0,0) is A1.
    a1_corner = detect_a1_corner_from_notch(
        image_np=image_np,
        layout=layout,
        rows=rows,
        cols=cols
    )

    layout = remap_layout_to_a1(
        layout=layout,
        rows=rows,
        cols=cols,
        a1_corner=a1_corner
    )

    print(
        f'[DEBUG] Plate {plate_index + 1}: '
        f'layout mapped {len(layout)} of {target} wells, A1={a1_corner}'
    )

    return {
        'plateIndex': plate_index,
        'layout': layout,
        'candidateCount': len(cluster),
        'a1Corner': a1_corner,
        'orientation': {
            'mainAxis': (
                float(main_axis[0]),
                float(main_axis[1])
            ),
            'secondaryAxis': (
                float(secondary_axis[0]),
                float(secondary_axis[1])
            ),
        },
    }


def detect_plate_layout_from_full_image(full_img, rows, cols):
    """
    Detect exactly one plate using barcode candidates from the full image.

    If more than one candidate cluster exists, use the cluster whose size is
    closest to the expected well count, then prefer its aggregate score.
    """
    candidates = detect_barcode_candidates_global(full_img, rows, cols)
    clusters = cluster_barcode_candidates(candidates, rows, cols)

    if not clusters:
        print('[DEBUG] No single-plate barcode cluster detected')
        return None

    target = rows * cols
    selected_cluster = max(
        clusters,
        key=lambda cluster: (
            -abs(len(cluster) - target),
            sum(float(candidate.get('score', 0)) for candidate in cluster),
        )
    )
    print(
        f'[DEBUG] Selected one plate cluster with '
        f'{len(selected_cluster)} candidate(s)'
    )

    return build_layout_from_barcode_cluster(
        selected_cluster,
        full_img,
        rows,
        cols,
        plate_index=0
    )


def scale_plate_layouts(plate_layouts, scale_x, scale_y, image_shape):
    """
    Scale detected barcode crop rectangles from a detection image back to the
    image that will actually be decoded.
    """
    max_h, max_w = image_shape
    scaled_layouts = []

    for plate in plate_layouts:
        scaled_plate = dict(plate)
        scaled_layout = {}

        for key, rect in plate.get('layout', {}).items():
            x1, y1, x2, y2 = rect
            scaled_layout[key] = clamp_rect(
                int(round(x1 * scale_x)),
                int(round(y1 * scale_y)),
                int(round(x2 * scale_x)),
                int(round(y2 * scale_y)),
                max_w,
                max_h
            )

        scaled_plate['layout'] = scaled_layout
        scaled_plate['scaledFromDetectionImage'] = True
        scaled_plate['scale'] = {
            'x': float(scale_x),
            'y': float(scale_y),
        }
        scaled_layouts.append(scaled_plate)

    return scaled_layouts


def crop_barcode_from_layout(image_np, row_idx, col_idx, layout):
    """
    Crop one barcode directly from a full-image barcode layout.
    """
    x1, y1, x2, y2 = layout[(row_idx, col_idx)]
    return image_np[y1:y2, x1:x2]


def draw_single_plate_debug(image_np, plate, rows, cols):
    """
    Create a debug image showing the selected plate's barcode crop boxes.
    """
    import cv2

    debug = cv2.cvtColor(image_np, cv2.COLOR_GRAY2BGR)
    layout = plate['layout']

    for r in range(rows):
        for c in range(cols):
            if (r, c) not in layout:
                continue

            x1, y1, x2, y2 = layout[(r, c)]
            cv2.rectangle(debug, (x1, y1), (x2, y2), (0, 0, 255), 2)

    return debug


def draw_grid_debug(plate_np, rows, cols, barcode_layout=None):
    import cv2

    debug = cv2.cvtColor(plate_np, cv2.COLOR_GRAY2BGR)
    for r in range(rows):
        for c in range(cols):
            x1, y1, x2, y2 = get_barcode_rect(
                plate_np, r, c, rows, cols, barcode_layout)
            cv2.rectangle(debug, (x1, y1), (x2, y2), (0, 0, 255), 3)
    return debug


def find_edge_clipped_positions(plate_np, rows, cols, row_labels, barcode_layout=None):
    ph, pw = plate_np.shape
    clipped = []
    for row_idx in range(rows):
        for col_idx in range(cols):
            x1, y1, x2, y2 = get_barcode_rect(
                plate_np, row_idx, col_idx, rows, cols, barcode_layout)
            if x1 <= 0 or y1 <= 0 or x2 >= pw or y2 >= ph:
                clipped.append(f'{row_labels[row_idx]}{col_idx + 1}')
    return clipped


def get_decode_worker_count(total_to_decode):
    configured = os.environ.get('LABSCAN_DECODE_WORKERS', '').strip()

    if configured:
        try:
            return max(1, min(int(configured), total_to_decode))
        except ValueError:
            print(
                f'[DEBUG] Invalid LABSCAN_DECODE_WORKERS={configured}; '
                'using automatic worker count'
            )

    cpu_count = os.cpu_count() or 4
    return max(
        2,
        min(total_to_decode, cpu_count, DECODE_WORKER_DEFAULT_MAX)
    )


def reject_duplicate_barcodes(results):
    """
    Tube barcodes should be unique within a scan. Duplicate successful reads are
    more likely weak/false decodes than real repeated samples, so reject them by
    default while preserving the rejected text for debugging/export inspection.
    """
    if ALLOW_DUPLICATE_BARCODES:
        return []

    by_plate_and_code = {}
    for result in results:
        if result.get('status') != 'success':
            continue
        barcode = result.get('barcode')
        if not barcode:
            continue
        key = (result.get('plateId', 'Plate_1'), barcode)
        by_plate_and_code.setdefault(key, []).append(result)

    rejected = []
    for (_plate_id, barcode), matches in by_plate_and_code.items():
        if len(matches) <= 1:
            continue

        for result in matches:
            result['status'] = 'error'
            result['rejectedBarcode'] = barcode
            result['barcode'] = None
            result['sampleName'] = None
            result['sampleType'] = None
            result['decodeIssue'] = 'duplicate-barcode'
            rejected.append(result)

    if rejected:
        print(
            f'[DEBUG] Rejected {len(rejected)} duplicate barcode read(s): '
            f'{sorted({r.get("position") for r in rejected})}'
        )

    return rejected


def save_failed_well_diagnostics(
        crops, plate_id, position, diagnostics, failed_crop_directory=None):
    """
    Persist source crops and decoder metadata for a failed well.

    failed_crop_directory is passed explicitly rather than read from
    scan_state: when this runs inside a process-pool worker (see
    decode_well_from_crops), the worker is a separate OS process with its
    own copy of scan_state, which never sees the main process's mutations
    to it -- reading scan_state here would silently produce no
    diagnostics at all in that context. Falls back to scan_state only for
    the single-process path (decode_plate_well, direct calls in tests).
    """
    import cv2

    root = (
        failed_crop_directory
        if failed_crop_directory is not None
        else scan_state.get('failedCropDirectory')
    )
    if not root:
        return None

    well_dir = os.path.join(root, f'{plate_id}_{position}')
    os.makedirs(well_dir, exist_ok=True)

    saved_crops = []
    for index, crop in enumerate(crops):
        normalized = normalize_decode_input(crop)
        if normalized is None:
            continue
        filename = f'source_crop_{index:02d}.png'
        path = os.path.join(well_dir, filename)
        if cv2.imwrite(path, normalized):
            saved_crops.append(filename)

    manifest = dict(diagnostics or {})
    manifest.update({
        'plateId': plate_id,
        'position': position,
        'savedSourceCrops': saved_crops,
    })
    with open(os.path.join(well_dir, 'diagnostics.json'), 'w',
              encoding='utf-8') as output:
        json.dump(manifest, output, indent=2)

    print(
        f'[DEBUG] Saved failed-well diagnostics for {plate_id} {position}: '
        f'{well_dir}'
    )
    return well_dir


def prepare_well_crops(image_for_plate, layout, fallback_contour,
                       rows, cols, row_idx, col_idx):
    """
    Extract one well's candidate crop images from the full plate image.

    This is deliberately separated from decode_well_from_crops so it can
    run in the MAIN process, before decode work is handed to a process
    pool: worker processes then only ever receive the small per-well
    crops they actually need, never the full plate image (which would
    otherwise get pickled and sent over IPC once per well -- for a
    ~35MB raw scan and 96 wells, that's over 3GB of redundant transfer
    for a single scan). Cropping itself is cheap (numpy slicing of a
    small region), so doing it up front in the main process costs little.

    Returns (fast_crop, crops) -- either may be None/empty.
    """
    fast_crop = None
    if not fallback_contour:
        fast_crop = crop_fast_grid_rect(
            image_for_plate, layout, row_idx, col_idx, rows, cols)

    if fallback_contour:
        crops = crop_well_variants(
            image_for_plate, row_idx, col_idx, rows, cols, layout)
    else:
        if (row_idx, col_idx) not in layout:
            crops = None
        else:
            crops = crop_barcode_variants_from_layout(
                image_for_plate, row_idx, col_idx, rows, cols, layout)

    return fast_crop, crops


def decode_well_from_crops(fast_crop, crops, plate_id, plate_index,
                           position, row_idx, col_idx,
                           failed_crop_directory=None):
    """
    Decode a well from crops already extracted by prepare_well_crops.

    Safe to run in a process-pool worker: takes only small, already-
    cropped images (not the full plate image or layout) and an explicit
    failed_crop_directory (not scan_state -- see save_failed_well_diagnostics
    for why that matters across process boundaries).
    """
    try:
        if crops is None:
            raise Exception('No barcode crop mapped for this well')

        if fast_crop is not None:
            barcode = decode_well(
                fast_crop,
                label=f'{plate_id} {position} fast-grid',
                max_attempts=DECODE_FAST_GRID_MAX_ATTEMPTS,
            )
            if barcode:
                return {
                    'plateId': plate_id,
                    'plateIndex': plate_index,
                    'position': position,
                    'row': row_idx,
                    'col': col_idx,
                    'status': 'success',
                    'barcode': barcode,
                    'sampleName': f'Sample {barcode}',
                    'sampleType': 'Unknown',
                    'decodeSource': 'fast-grid-crop',
                }

        diagnostics = {}
        barcode = decode_crop_variants(
            crops,
            label=f'{plate_id} {position}',
            diagnostics=diagnostics,
        )

        if barcode:
            return {
                'plateId': plate_id,
                'plateIndex': plate_index,
                'position': position,
                'row': row_idx,
                'col': col_idx,
                'status': 'success',
                'barcode': barcode,
                'sampleName': f'Sample {barcode}',
                'sampleType': 'Unknown',
                'decodeSource': 'crop-recovery',
            }

        diagnostic_dir = save_failed_well_diagnostics(
            crops,
            plate_id,
            position,
            diagnostics,
            failed_crop_directory=failed_crop_directory,
        )
        return {
            'plateId': plate_id,
            'plateIndex': plate_index,
            'position': position,
            'row': row_idx,
            'col': col_idx,
            'status': 'error',
            'barcode': None,
            'sampleName': None,
            'sampleType': None,
            'decodeIssue': diagnostics.get(
                'reason', 'no-datamatrix-result'),
            'decodeDiagnostics': diagnostics,
            'diagnosticDirectory': diagnostic_dir,
        }

    except Exception as e:
        print(f'[DEBUG] Decode error for {plate_id} {position}: {e}')

        return {
            'plateId': plate_id,
            'plateIndex': plate_index,
            'position': position,
            'row': row_idx,
            'col': col_idx,
            'status': 'error',
            'barcode': None,
            'sampleName': None,
            'sampleType': None,
            'decodeIssue': 'decode-exception',
            'decodeDiagnostics': {'exception': str(e)},
        }


def decode_plate_well(image_for_plate, layout, fallback_contour,
                      rows, cols, row_labels, plate_id, plate_index,
                      row_idx, col_idx, predecoded_layout=None):
    """
    Single-process convenience wrapper around prepare_well_crops +
    decode_well_from_crops -- crops and decodes in one call, in whichever
    process/thread calls it. Used directly wherever process-pool
    submission isn't in play (tests, and any single-well ad hoc call);
    run_scan's live scan path calls the two split functions itself (see
    prepare_well_crops docstring for why).
    """
    position = f"{row_labels[row_idx]}{col_idx + 1}"

    if predecoded_layout and (row_idx, col_idx) in predecoded_layout:
        barcode = predecoded_layout[(row_idx, col_idx)]
        if barcode:
            return {
                'plateId': plate_id,
                'plateIndex': plate_index,
                'position': position,
                'row': row_idx,
                'col': col_idx,
                'status': 'success',
                'barcode': barcode,
                'sampleName': f'Sample {barcode}',
                'sampleType': 'Unknown',
                'decodeSource': 'whole-plate',
            }

    fast_crop, crops = prepare_well_crops(
        image_for_plate, layout, fallback_contour, rows, cols,
        row_idx, col_idx)

    return decode_well_from_crops(
        fast_crop, crops, plate_id, plate_index, position, row_idx,
        col_idx, failed_crop_directory=scan_state.get('failedCropDirectory'))


def run_scan(rows, cols, row_labels, scanner_name=''):
    global scan_state

    total_wells = rows * cols
    results = []
    plates_output = []
    duplicate_rejections = []

    try:
        print(f"[DEBUG] scanner_name received: '{scanner_name}'")

        failed_crop_directory = os.path.join(
            tempfile.gettempdir(),
            'labscan_failed_crops',
            datetime.now().strftime('%Y%m%d_%H%M%S_%f'),
        )
        os.makedirs(failed_crop_directory, exist_ok=True)
        scan_state['failedCropDirectory'] = failed_crop_directory

        image_path = None

        if scanner_name and 'Demo' not in scanner_name:
            scan_state['message'] = 'Capturing image from scanner...'

            try:
                image_path = capture_image(scanner_name, rows, cols)
                print(f"[DEBUG] image_path = {image_path}")

                scan_state['message'] = 'Image captured — detecting plates...'

            except Exception as e:
                print(f"[DEBUG] Scanner error: {e}")

                scan_state['message'] = (
                    f'Scanner error: {str(e)} — falling back to demo'
                )

                image_path = None

        else:
            print('[DEBUG] Skipped capture — running in demo mode')

        if not image_path:
            scan_state['demoMode'] = True
            scan_state['message'] = 'Demo mode - generating sample scan data...'

        full_img = None
        plate_layouts = []
        use_barcode_first = False

        if image_path:
            try:
                import cv2
                import shutil

                raw_debug_path = os.path.join(
                    tempfile.gettempdir(),
                    'labscan_raw_scan_debug.bmp'
                )

                try:
                    shutil.copyfile(image_path, raw_debug_path)
                    print(f'[DEBUG] Raw scan saved to: {raw_debug_path}')
                except Exception as copy_exc:
                    print(f'[DEBUG] Raw scan debug copy failed: {copy_exc}')

                full_img_raw = cv2.imread(image_path, cv2.IMREAD_GRAYSCALE)

                if full_img_raw is None:
                    raise Exception(
                        f'Could not load scanner image: {image_path}')

                print(f'[DEBUG] full scan image shape: {full_img_raw.shape}')

                preview_image_path = os.path.join(
                    tempfile.gettempdir(), 'labscan_current_scan.jpg')

                full_img_for_detection = normalize_full_image_for_detection(
                    full_img_raw, scanner_name=scanner_name)
                if full_img_for_detection is None:
                    full_img_for_detection = full_img_raw

                glare_detected, glare_blobs = detect_glare_regions(
                    full_img_raw)
                scan_state['glareDetected'] = glare_detected
                scan_state['glareRegionCount'] = len(glare_blobs)
                if glare_detected:
                    print(
                        f'[DEBUG] Ambient-light glare detected: '
                        f'{len(glare_blobs)} region(s)'
                    )

                detection_img = normalize_plate_for_decoding(
                    full_img_for_detection)
                scale_y = full_img_raw.shape[0] / detection_img.shape[0]
                scale_x = full_img_raw.shape[1] / detection_img.shape[1]
                full_img = full_img_raw
                print(
                    f'[DEBUG] detection image shape: {detection_img.shape}, '
                    f'scale back x={scale_x:.3f}, y={scale_y:.3f}'
                )

                # Primary path:
                # detect on a smaller full-bed image, then decode raw pixels.
                plate_layout = detect_plate_layout_from_full_image(
                    detection_img,
                    rows,
                    cols
                )
                plate_layouts = []
                if plate_layout:
                    plate_layouts = scale_plate_layouts(
                        [plate_layout],
                        scale_x,
                        scale_y,
                        full_img.shape
                    )

                if plate_layouts:
                    use_barcode_first = True

                    debug = draw_single_plate_debug(
                        full_img,
                        plate_layouts[0],
                        rows,
                        cols
                    )

                    cv2.imwrite(
                        os.path.join(
                            tempfile.gettempdir(),
                            'labscan_single_plate_debug.png'
                        ),
                        debug
                    )

                    scan_state['message'] = (
                        'Detected plate — decoding wells...'
                    )

                    print(
                        '[DEBUG] Using barcode-first single-plate detection'
                    )

                else:
                    # Fallback path:
                    # use your old single-plate contour-based method.
                    print(
                        '[DEBUG] Barcode-first detection failed; '
                        'falling back to old single-plate contour detection'
                    )

                    plate_np = prepare_plate(image_path, rows, cols)
                    plate_np = normalize_plate_for_decoding(plate_np)
                    plate_np_for_layout = normalize_full_image_for_detection(
                        plate_np, scanner_name=scanner_name)
                    if plate_np_for_layout is None:
                        plate_np_for_layout = plate_np

                    barcode_layout = detect_barcode_layout(
                        plate_np_for_layout,
                        rows,
                        cols
                    )

                    plate_layouts = [{
                        'plateIndex': 0,
                        'image': plate_np,
                        'layout': barcode_layout,
                        'fallbackContour': True,
                    }]

                    debug = draw_grid_debug(
                        plate_np,
                        rows,
                        cols,
                        barcode_layout
                    )

                    cv2.imwrite(
                        os.path.join(
                            tempfile.gettempdir(),
                            'labscan_grid_debug.png'
                        ),
                        debug
                    )

                    scan_state['message'] = 'Plate ready — decoding wells...'

                if plate_layouts:
                    try:
                        preview_plate = plate_layouts[0]
                        preview_source = preview_plate.get('image', full_img)
                        preview_layout = preview_plate.get('layout', {})
                        rects = list(preview_layout.values())
                        if preview_source is not None and rects:
                            x1 = min(r[0] for r in rects)
                            y1 = min(r[1] for r in rects)
                            x2 = max(r[2] for r in rects)
                            y2 = max(r[3] for r in rects)
                            pad_x = int((x2 - x1) * 0.12)
                            pad_y = int((y2 - y1) * 0.12)
                            px1, py1, px2, py2 = clamp_rect(
                                x1 - pad_x, y1 - pad_y, x2 + pad_x, y2 + pad_y,
                                preview_source.shape[1], preview_source.shape[0]
                            )
                            plate_crop_preview = preview_source[py1:py2, px1:px2]
                            if plate_crop_preview.size:
                                cv2.imwrite(preview_image_path,
                                            plate_crop_preview)
                                scan_state['imagePath'] = preview_image_path
                                scan_state['imageReady'] = True
                                scan_state['imageUpdatedAt'] = time.time()

                                preview_plate_index = preview_plate.get(
                                    'plateIndex', 0)
                                preview_plate_id = (
                                    f'Plate_{preview_plate_index + 1}')
                                crop_w = px2 - px1
                                crop_h = py2 - py1
                                well_rects = []
                                for (row_idx, col_idx), rect in preview_layout.items():
                                    rx1, ry1, rx2, ry2 = clamp_rect(
                                        rect[0] - px1, rect[1] - py1,
                                        rect[2] - px1, rect[3] - py1,
                                        crop_w, crop_h,
                                    )
                                    row_label = (
                                        row_labels[row_idx]
                                        if row_idx < len(row_labels)
                                        else str(row_idx)
                                    )
                                    well_rects.append({
                                        'plateId': preview_plate_id,
                                        'row': row_idx,
                                        'col': col_idx,
                                        'position': f'{row_label}{col_idx + 1}',
                                        'x1': rx1, 'y1': ry1,
                                        'x2': rx2, 'y2': ry2,
                                    })
                                scan_state['wellRects'] = well_rects
                                scan_state['imageWidth'] = crop_w
                                scan_state['imageHeight'] = crop_h
                    except Exception as crop_preview_exc:
                        print(
                            f'[DEBUG] Failed to save cropped plate preview: '
                            f'{crop_preview_exc}')

            except Exception as e:
                print(f'[DEBUG] Plate detection error: {e}')

                scan_state['message'] = (
                    f'Plate detection error: {str(e)} — falling back to demo'
                )

                plate_layouts = []
                full_img = None

        if plate_layouts:
            completed_wells = 0
            total_to_decode = len(plate_layouts) * total_wells
            decode_workers = get_decode_worker_count(total_to_decode)
            plate_meta = []
            plate_results_by_id = {}
            future_to_position = {}

            print(
                f'[DEBUG] Decoding {total_to_decode} wells with '
                f'{decode_workers} worker processes'
            )

            scan_state['message'] = (
                f'Decoding {total_to_decode} wells with '
                f'{decode_workers} workers...'
            )

            # failed_crop_directory is read here, in the main process,
            # and passed explicitly to each worker -- see
            # save_failed_well_diagnostics for why reading scan_state
            # directly inside a worker process wouldn't see it.
            failed_crop_directory = scan_state.get('failedCropDirectory')

            # Process pool, not threads: decode work is CPU-bound Python
            # (variant generation, OpenCV preprocessing) as well as
            # native calls, and giving each well's decode genuinely
            # isolated CPU access (no GIL contention with 7 sibling
            # workers) removes a source of the wall-clock/real-progress
            # mismatch the attempt-count budgets above were built to
            # tolerate -- the two changes address the same root problem
            # from different ends. Cropping happens here in the main
            # process (see prepare_well_crops) so only small per-well
            # images cross the process boundary, not the full plate scan.
            with ProcessPoolExecutor(max_workers=decode_workers) as executor:
                for plate_counter, plate in enumerate(plate_layouts):
                    plate_index = plate.get('plateIndex', plate_counter)
                    plate_id = f'Plate_{plate_index + 1}'
                    image_for_plate = plate.get('image', full_img)
                    layout = plate.get('layout', {})
                    fallback_contour = plate.get('fallbackContour', False)
                    predecoded_layout = None

                    plate_meta.append({
                        'plateId': plate_id,
                        'plateIndex': plate_index,
                    })
                    plate_results_by_id[plate_id] = []

                    for row_idx in range(rows):
                        for col_idx in range(cols):
                            position = (
                                f"{row_labels[row_idx]}{col_idx + 1}"
                            )

                            if (predecoded_layout
                                    and (row_idx, col_idx)
                                    in predecoded_layout):
                                barcode = predecoded_layout[
                                    (row_idx, col_idx)]
                                if barcode:
                                    # Resolve locally instead of
                                    # executor.submit: a lambda/closure
                                    # isn't picklable, which
                                    # ProcessPoolExecutor requires for
                                    # anything it's asked to run.
                                    future = Future()
                                    future.set_result({
                                        'plateId': plate_id,
                                        'plateIndex': plate_index,
                                        'position': position,
                                        'row': row_idx,
                                        'col': col_idx,
                                        'status': 'success',
                                        'barcode': barcode,
                                        'sampleName': f'Sample {barcode}',
                                        'sampleType': 'Unknown',
                                        'decodeSource': 'whole-plate',
                                    })
                                    future_to_position[future] = (
                                        plate_id, position)
                                    continue

                            fast_crop, crops = prepare_well_crops(
                                image_for_plate, layout, fallback_contour,
                                rows, cols, row_idx, col_idx)

                            future = executor.submit(
                                decode_well_from_crops,
                                fast_crop,
                                crops,
                                plate_id,
                                plate_index,
                                position,
                                row_idx,
                                col_idx,
                                failed_crop_directory,
                            )
                            future_to_position[future] = (
                                plate_id,
                                position
                            )

                for future in as_completed(future_to_position):
                    plate_id, position = future_to_position[future]

                    try:
                        result = future.result()
                    except Exception as e:
                        print(
                            f'[DEBUG] Unexpected decode worker error for '
                            f'{plate_id} {position}: {e}'
                        )
                        result = {
                            'plateId': plate_id,
                            'plateIndex': int(
                                plate_id.replace('Plate_', '')
                            ) - 1,
                            'position': position,
                            'row': None,
                            'col': None,
                            'status': 'error',
                            'barcode': None,
                            'sampleName': None,
                            'sampleType': None,
                        }

                    plate_results_by_id.setdefault(plate_id, []).append(result)
                    results.append(result)
                    completed_wells += 1

                    results.sort(key=lambda r: (
                        r.get('plateIndex', 0),
                        r.get('row') if r.get('row') is not None else rows,
                        r.get('col') if r.get('col') is not None else cols,
                    ))
                    scan_state['results'] = results
                    scan_state['progress'] = int(
                        (completed_wells / max(1, total_to_decode)) * 100
                    )
                    scan_state['message'] = (
                        f'Decoded {completed_wells} of {total_to_decode} '
                        f'wells...'
                    )

            duplicate_rejections = reject_duplicate_barcodes(results)
            if duplicate_rejections:
                scan_state['results'] = results

            for plate in plate_meta:
                plate_id = plate['plateId']
                plate_index = plate['plateIndex']
                plate_results = sorted(
                    plate_results_by_id.get(plate_id, []),
                    key=lambda r: (
                        r.get('row') if r.get('row') is not None else rows,
                        r.get('col') if r.get('col') is not None else cols,
                    )
                )

                plates_output.append({
                    'plateId': plate_id,
                    'plateIndex': plate_index,
                    'rows': rows,
                    'cols': cols,
                    'results': plate_results,
                    'summary': {
                        'total': len(plate_results),
                        'decoded': sum(
                            1 for r in plate_results
                            if r['status'] == 'success'
                        ),
                        'errors': sum(
                            1 for r in plate_results
                            if r['status'] == 'error'
                        ),
                        'empty': sum(
                            1 for r in plate_results
                            if r['status'] == 'empty'
                        ),
                    },
                })

            results.sort(key=lambda r: (
                r.get('plateIndex', 0),
                r.get('row') if r.get('row') is not None else rows,
                r.get('col') if r.get('col') is not None else cols,
            ))
            scan_state['results'] = results

        else:
            # Demo mode.
            for row_idx in range(rows):
                for col_idx in range(cols):
                    position = f"{row_labels[row_idx]}{col_idx + 1}"
                    well_num = row_idx * cols + col_idx

                    scan_state['message'] = f'Decoding {position}...'
                    scan_state['progress'] = int(
                        (well_num / total_wells) * 100
                    )

                    time.sleep(0.05)

                    rand = random.random()

                    if rand < 0.05:
                        result = {
                            'plateId': 'Plate_1',
                            'plateIndex': 0,
                            'position': position,
                            'row': row_idx,
                            'col': col_idx,
                            'status': 'empty',
                            'barcode': None,
                            'sampleName': None,
                            'sampleType': None,
                        }

                    elif rand < 0.15:
                        result = {
                            'plateId': 'Plate_1',
                            'plateIndex': 0,
                            'position': position,
                            'row': row_idx,
                            'col': col_idx,
                            'status': 'error',
                            'barcode': None,
                            'sampleName': None,
                            'sampleType': None,
                        }

                    else:
                        barcode = f'SMP-{str(well_num + 1).zfill(4)}'

                        result = {
                            'plateId': 'Plate_1',
                            'plateIndex': 0,
                            'position': position,
                            'row': row_idx,
                            'col': col_idx,
                            'status': 'success',
                            'barcode': barcode,
                            'sampleName': f'Sample {barcode}',
                            'sampleType': [
                                'Cell Line',
                                'Blood Serum',
                                'Tissue Extract',
                                'Compound'
                            ][well_num % 4],
                        }

                    results.append(result)
                    scan_state['results'] = results

            plates_output.append({
                'plateId': 'Plate_1',
                'plateIndex': 0,
                'rows': rows,
                'cols': cols,
                'results': results,
            })

        scan_state['progress'] = 100
        scan_state['done'] = True
        scan_state['plates'] = plates_output

        success_count = len([
            r for r in results
            if r['status'] == 'success'
        ])

        scan_state['message'] = (
            f'Scan complete! {success_count} of {len(results)} '
            'barcodes read from the plate.'
        )

        if scan_state.get('demoMode'):
            scan_state['message'] = (
                f'Demo scan complete. Generated {len(results)} sample wells; '
                'these are not scanner results.'
            )

        if use_barcode_first:
            scan_state['message'] += (
                ' Detection mode: barcode-first single-plate.'
            )

        if duplicate_rejections:
            scan_state['message'] += (
                f' Rejected {len(duplicate_rejections)} duplicate read(s).'
            )

        capture_quality = scan_state.get('captureQuality') or {}
        sharpness = capture_quality.get('sharpness')
        if (sharpness is not None
                and sharpness < SCAN_QUALITY_SHARPNESS_WARNING):
            scan_state['message'] += (
                ' Scan quality warning: barcode sharpness was low; '
                'rescanning may improve unread wells.'
            )

        if scan_state.get('glareDetected'):
            scan_state['message'] += (
                ' Ambient light warning: glare detected on the plate bed '
                '(likely light shining directly onto the open scanner); '
                'running a calibration reference scan may improve unread '
                'wells.'
            )

    except Exception as e:
        scan_state['done'] = True
        scan_state['message'] = f'Error: {str(e)}'


# ── Export endpoints ───────────────────────────────────────────────────────────
# ── Solid/export helpers ──────────────────────────────────────────────────────
def safe_filename(name):
    """
    Convert a project or plate name into a safe filename.
    Example: 'Plate 001 / Test' -> 'Plate_001_Test'
    """
    name = name.strip() or "scan"
    name = re.sub(r"[^A-Za-z0-9_.-]+", "_", name)
    return name.strip("_") or "scan"


def build_scan_result(project, results, scanner_name=None):
    """
    Convert the frontend/backend result list into one structured scan object.
    This becomes the main JSON object that can be saved locally or uploaded to Solid.
    """
    total = len(results)
    decoded = sum(1 for r in results if r.get("status") == "success")
    errors = sum(1 for r in results if r.get("status") == "error")
    empty = sum(1 for r in results if r.get("status") == "empty")

    return {
        "project": project,
        "scanner": scanner_name,
        "scanDate": datetime.utcnow().isoformat() + "Z",
        "summary": {
            "total": total,
            "decoded": decoded,
            "errors": errors,
            "empty": empty,
        },
        "wells": results,
    }


def scan_result_to_csv(results):
    """
    Convert well results to CSV text.
    Retains the Plate column for export compatibility.
    """
    output = StringIO()
    writer = csv.writer(output)

    writer.writerow([
        "Plate",
        "Well",
        "Status",
        "Barcode",
        "Sample Name",
        "Sample Type"
    ])

    for r in results:
        writer.writerow([
            r.get("plateId", "Plate_1"),
            r.get("position", ""),
            r.get("status", ""),
            r.get("barcode") or "",
            r.get("sampleName") or "",
            r.get("sampleType") or "",
        ])

    return output.getvalue()


def scan_result_to_json(project, results, scanner_name=None):
    """
    Convert scan results to structured JSON.
    """
    return build_scan_result(project, results, scanner_name=scanner_name)


@app.route('/api/export/csv', methods=['POST'])
def export_csv():
    data = request.json
    results = data.get('results', [])
    project = data.get('projectName', 'scan')

    csv_content = scan_result_to_csv(results)

    return jsonify({
        'content': csv_content,
        'filename': f'{safe_filename(project)}_results.csv'
    })


@app.route('/api/export/json', methods=['POST'])
def export_json():
    data = request.json
    results = data.get('results', [])
    project = data.get('projectName', 'scan')
    scanner_name = data.get('scanner', None)

    output = scan_result_to_json(project, results, scanner_name=scanner_name)

    return jsonify(output)


def parse_scan_dpi_list(configured):
    dpis = []

    for part in str(configured or '').split(','):
        part = part.strip()
        if not part:
            continue
        try:
            dpi = int(part)
        except ValueError:
            print(f'[DEBUG] Ignoring invalid scan DPI value: {part}')
            continue
        if dpi < 100 or dpi > 2400:
            print(f'[DEBUG] Ignoring out-of-range scan DPI value: {dpi}')
            continue
        if dpi not in dpis:
            dpis.append(dpi)

    return dpis


def get_scan_dpi_list(scanner_name=None):
    configured = os.environ.get('LABSCAN_DPI_LIST')

    if configured:
        dpis = parse_scan_dpi_list(configured)
        return dpis or parse_scan_dpi_list(SCAN_DPI_LIST_DEFAULT)

    return get_default_scan_dpis(scanner_name)


def score_scan_image_quality(image_path, rows, cols):
    """
    Rank a captured scan before decoding. A good scan has about rows*cols
    barcode-like square candidates and crisp high-frequency detail inside them.
    This lets different scanners settle on their best DPI automatically.
    """
    import cv2
    import numpy as np

    image = cv2.imread(image_path, cv2.IMREAD_GRAYSCALE)
    if image is None:
        return {
            'score': -1.0,
            'candidateCount': 0,
            'sharpness': 0.0,
            'shape': None,
        }

    target = rows * cols
    corrected = normalize_full_image_for_detection(image)
    if corrected is None:
        corrected = image

    detection_img = normalize_plate_for_decoding(corrected)
    candidates = detect_barcode_candidates_global(detection_img, rows, cols)
    candidate_count = len(candidates)

    count_score = max(0.0, 1.0 - abs(candidate_count - target) / target)
    coverage_score = min(candidate_count, target) / target

    sharpness_values = []
    for candidate in sorted(candidates, key=lambda item: item['score'],
                            reverse=True)[:target]:
        x, y, w, h = candidate['rect']
        pad = max(2, int(max(w, h) * 0.15))
        x1, y1, x2, y2 = clamp_rect(
            x - pad,
            y - pad,
            x + w + pad,
            y + h + pad,
            detection_img.shape[1],
            detection_img.shape[0],
        )
        crop = detection_img[y1:y2, x1:x2]
        if crop.size:
            sharpness_values.append(float(cv2.Laplacian(
                crop, cv2.CV_64F).var()))

    sharpness = float(np.median(sharpness_values)) if sharpness_values else 0.0
    # Do not fully cap sharpness. When two DPIs both find all 96 candidates,
    # the sharper scan should win instead of whichever one was captured first.
    sharpness_score = min(2.5, sharpness / 4500.0)
    score = (coverage_score * 3.0) + (count_score * 2.0) + sharpness_score

    return {
        'score': float(score),
        'candidateCount': int(candidate_count),
        'targetCandidateCount': int(target),
        'sharpness': float(sharpness),
        'shape': tuple(int(v) for v in image.shape[:2]),
    }


def select_best_capture(captures, rows, cols):
    scored = []

    for capture in captures:
        quality = score_scan_image_quality(capture['path'], rows, cols)
        capture = dict(capture)
        capture['quality'] = quality
        scored.append(capture)
        print(
            f"[DEBUG] capture dpi={capture.get('dpi')} "
            f"score={quality['score']:.3f} "
            f"candidates={quality['candidateCount']} "
            f"sharpness={quality['sharpness']:.1f} "
            f"shape={quality['shape']}"
        )

    if not scored:
        raise Exception('No scanner captures were produced')

    def capture_rank(capture):
        quality = capture['quality']
        target = quality.get('targetCandidateCount', rows * cols)
        candidate_count = quality.get('candidateCount', 0)
        candidate_error = abs(candidate_count - target)
        return (
            quality['score'],
            -candidate_error,
            min(candidate_count, target),
            quality['sharpness'],
            capture.get('dpi') or 0,
        )

    best = max(scored, key=capture_rank)
    print(
        f"[DEBUG] selected capture dpi={best.get('dpi')} "
        f"score={best['quality']['score']:.3f} "
        f"candidates={best['quality']['candidateCount']} "
        f"sharpness={best['quality']['sharpness']:.1f}"
    )
    return best


def capture_image(scanner_name, rows=8, cols=12):
    errors = []
    driver, _, device_name = scanner_name.partition(': ')
    dpis = get_scan_dpi_list(scanner_name)
    print(f"[DEBUG] scan DPI list for '{scanner_name}': {dpis}")

    def capture_with_driver(capture_fn, name):
        captures = []
        for dpi in dpis:
            try:
                scan_state['message'] = f'Capturing image at {dpi} DPI...'
                path = capture_fn(name, dpi=dpi)
                captures.append({'dpi': dpi, 'path': path})
            except Exception as exc:
                errors.append(f'{capture_fn.__name__} {dpi} DPI: {exc}')
                print(
                    f'[DEBUG] Capture failed at {dpi} DPI via '
                    f'{capture_fn.__name__}: {exc}'
                )
        if captures:
            selected = select_best_capture(captures, rows, cols)
            scan_state['captureDpi'] = selected.get('dpi')
            scan_state['captureQuality'] = selected.get('quality')
            return selected['path']
        return None

    if driver == 'WIA' and device_name and is_windows():
        result = capture_with_driver(capture_image_wia, device_name)
        if result:
            return result
    if driver == 'TWAIN' and device_name and is_windows():
        result = capture_with_driver(capture_image_twain, device_name)
        if result:
            return result
    if driver == 'ICA' and device_name and is_macos():
        result = capture_with_driver(
            scanner_ica.capture_image_ica, device_name)
        if result:
            return result
    if driver == 'SANE' and device_name and (is_macos() or is_linux()):
        result = capture_with_driver(
            scanner_sane.capture_image_sane, device_name)
        if result:
            return result

    # Fallback: the scanner name didn't carry a recognized driver prefix.
    # Only retry with drivers that exist on this OS.
    if is_windows():
        try:
            result = capture_with_driver(capture_image_wia, scanner_name)
            if result:
                return result
        except Exception as exc:
            errors.append(f'WIA: {exc}')

        try:
            result = capture_with_driver(capture_image_twain, scanner_name)
            if result:
                return result
        except Exception as exc:
            errors.append(f'TWAIN: {exc}')

    if is_macos():
        try:
            result = capture_with_driver(
                scanner_ica.capture_image_ica, scanner_name)
            if result:
                return result
        except Exception as exc:
            errors.append(f'ICA: {exc}')

    if is_macos() or is_linux():
        try:
            result = capture_with_driver(
                scanner_sane.capture_image_sane, scanner_name)
            if result:
                return result
        except Exception as exc:
            errors.append(f'SANE: {exc}')

    raise Exception('Scanner capture failed. ' + ' | '.join(errors))


def configure_twain_flatbed_source(source, dpi=300):
    """
    Configure TWAIN scanner for consistent flatbed capture.

    Goal:
    - grayscale
    - 8-bit
    - requested DPI
    - no auto crop/rotate/deskew
    - attempt full-bed scan frame when supported
    """
    from twain.lowlevel import constants

    def try_set(cap, cap_type, value, label):
        try:
            source.set_capability(cap, cap_type, value)
            print(f'[DEBUG] TWAIN {label} set to {value}')
            return True
        except Exception as exc:
            print(f'[DEBUG] TWAIN {label} not applied: {exc}')
            return False

    # Basic image settings
    try_set(constants.ICAP_UNITS, constants.TWTY_UINT16,
            constants.TWUN_INCHES, 'units')

    try_set(constants.ICAP_PIXELTYPE, constants.TWTY_UINT16,
            constants.TWPT_GRAY, 'pixel type')

    try_set(constants.ICAP_BITDEPTH, constants.TWTY_UINT16,
            8, 'bit depth')

    try_set(constants.ICAP_XRESOLUTION, constants.TWTY_FIX32,
            dpi, 'horizontal resolution')

    try_set(constants.ICAP_YRESOLUTION, constants.TWTY_FIX32,
            dpi, 'vertical resolution')

    # Disable driver auto-adjustments
    twain_optional_settings = [
        ('automatic border detection',
         getattr(constants, 'ICAP_AUTOMATICBORDERDETECTION', None),
         constants.TWTY_BOOL,
         False),

        ('automatic deskew',
         getattr(constants, 'ICAP_AUTOMATICDESKEW', None),
         constants.TWTY_BOOL,
         False),

        ('automatic rotate',
         getattr(constants, 'ICAP_AUTOMATICROTATE', None),
         constants.TWTY_BOOL,
         False),

        ('automatic crop uses frame',
         getattr(constants, 'ICAP_AUTOMATICCROPUSESFRAME', None),
         constants.TWTY_BOOL,
         False),

        ('autosize',
         getattr(constants, 'ICAP_AUTOSIZE', None),
         constants.TWTY_UINT16,
         getattr(constants, 'TWAS_NONE', 0)),
    ]

    for label, cap, cap_type, value in twain_optional_settings:
        if cap is not None:
            try_set(cap, cap_type, value, label)

    neutral_image_settings = [
        ('automatic brightness',
         getattr(constants, 'ICAP_AUTOBRIGHT', None),
         constants.TWTY_BOOL,
         False),

        ('brightness',
         getattr(constants, 'ICAP_BRIGHTNESS', None),
         constants.TWTY_FIX32,
         0),

        ('contrast',
         getattr(constants, 'ICAP_CONTRAST', None),
         constants.TWTY_FIX32,
         0),
    ]

    for label, cap, cap_type, value in neutral_image_settings:
        if cap is not None:
            try_set(cap, cap_type, value, label)

    # Best-effort explicit full-bed frame.
    # Many Python TWAIN wrappers/drivers do not expose this consistently,
    # so this part is intentionally defensive.
    full_bed_width_inches = 8.5
    full_bed_height_inches = 11.7

    try:
        if hasattr(source, 'SetImageLayout'):
            source.SetImageLayout(0.0, 0.0,
                                  full_bed_width_inches,
                                  full_bed_height_inches)
            print('[DEBUG] TWAIN image layout set using SetImageLayout')
        elif hasattr(source, 'set_image_layout'):
            source.set_image_layout(0.0, 0.0,
                                    full_bed_width_inches,
                                    full_bed_height_inches)
            print('[DEBUG] TWAIN image layout set using set_image_layout')
        else:
            print(
                '[DEBUG] TWAIN image layout method not available; relying on autosize/full-bed settings')
    except Exception as exc:
        print(f'[DEBUG] TWAIN image layout not applied: {exc}')


def capture_image_twain(scanner_name, dpi=300):
    import twain
    from twain.lowlevel import constants

    sm = twain.SourceManager(0)
    source = None
    try:
        source_name = scanner_name
        sources = sm.GetSourceList()
        if scanner_name not in sources:
            matches = [
                name for name in sources if scanner_name in name or name in scanner_name]
            if matches:
                source_name = matches[0]

        source = sm.OpenSource(source_name)
        if source is None:
            raise Exception(f'TWAIN scanner not found: {scanner_name}')

        configure_twain_flatbed_source(source, dpi=dpi)

        output_path = os.path.join(
            tempfile.gettempdir(), f'labscan_plate_twain_{dpi}dpi.bmp')
        if os.path.exists(output_path):
            os.remove(output_path)

        try:
            source.RequestAcquire(False, False)
            handle, _count = source.XferImageNatively()
            twain.DIBToBMFile(handle, output_path)
        finally:
            try:
                source.HideUI()
            except Exception:
                pass

        if os.path.exists(output_path):
            return output_path
        raise Exception('TWAIN image file was not saved correctly')
    finally:
        if source is not None:
            try:
                source.destroy()
            except Exception:
                pass
        try:
            sm.destroy()
        except Exception:
            pass


def capture_image_wia(scanner_name, dpi=300):
    import win32com.client
    import pythoncom

    pythoncom.CoInitialize()

    try:
        wia = win32com.client.Dispatch('WIA.DeviceManager')

        device = None
        for d in wia.DeviceInfos:
            if scanner_name in d.Properties('Name').Value:
                device = d.Connect()
                break

        if not device:
            raise Exception(f'Scanner not found: {scanner_name}')

        item = device.Items(1)

        configure_wia_flatbed_item(item, dpi=dpi)

        wia_format = "{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}"  # BMP
        image = item.Transfer(wia_format)

        output_path = os.path.join(
            tempfile.gettempdir(), f'labscan_plate_{dpi}dpi.bmp')
        if os.path.exists(output_path):
            os.remove(output_path)

        image.SaveFile(output_path)

        if os.path.exists(output_path):
            return output_path
        raise Exception('Image file was not saved correctly')
    finally:
        pythoncom.CoUninitialize()


WIA_X_RESOLUTION = 6147
WIA_Y_RESOLUTION = 6148
WIA_X_POSITION = 6149
WIA_Y_POSITION = 6150
WIA_X_EXTENT = 6151
WIA_Y_EXTENT = 6152
WIA_DATA_TYPE = 4103
WIA_BITS_PER_PIXEL = 4104
WIA_BRIGHTNESS = 6154
WIA_CONTRAST = 6155
WIA_DATA_GRAYSCALE = 2
WIA_FULL_BED_INCHES = (8.5, 11.7)


def get_wia_property(item, prop_id=None, prop_name=None):
    for prop in item.Properties:
        if prop_id is not None and prop.PropertyID == prop_id:
            return prop
        if prop_name and prop_name.lower() in prop.Name.lower():
            return prop
    return None


def log_wia_properties(item):
    if os.environ.get('LABSCAN_LOG_WIA_PROPERTIES', '1').strip().lower() in (
            '0', 'false', 'no'):
        return

    try:
        print('[DEBUG] WIA item properties:')
        for prop in item.Properties:
            try:
                value = prop.Value
            except Exception:
                value = '<unreadable>'
            print(
                f'[DEBUG]   {prop.PropertyID}: {prop.Name} = {value}'
            )
    except Exception as exc:
        print(f'[DEBUG] Could not list WIA properties: {exc}')


def set_wia_property(item, prop_id, value, label):
    prop = get_wia_property(item, prop_id=prop_id)
    if prop is None:
        print(f'[DEBUG] WIA property unavailable: {label}')
        return None

    try:
        min_value = getattr(prop, 'SubTypeMin', None)
        max_value = getattr(prop, 'SubTypeMax', None)
        if min_value is not None:
            value = max(value, min_value)
        if max_value is not None and max_value > 0:
            value = min(value, max_value)
        prop.Value = int(value)
        print(f'[DEBUG] WIA {label} set to {prop.Value}')
        return prop.Value
    except Exception as exc:
        print(f'[DEBUG] WIA {label} not applied: {exc}')
        return None


def set_wia_property_by_name(item, name_fragments, value, label):
    fragments = tuple(fragment.lower() for fragment in name_fragments)
    applied = []

    for prop in item.Properties:
        prop_name = str(getattr(prop, 'Name', '')).lower()
        if not any(fragment in prop_name for fragment in fragments):
            continue

        try:
            original = prop.Value
            target = value
            min_value = getattr(prop, 'SubTypeMin', None)
            max_value = getattr(prop, 'SubTypeMax', None)
            if isinstance(target, (int, float)):
                if min_value is not None:
                    target = max(target, min_value)
                if max_value is not None and max_value > 0:
                    target = min(target, max_value)
                target = int(target)

            prop.Value = target
            applied.append((prop.PropertyID, prop.Name, original, prop.Value))
            print(
                f'[DEBUG] WIA {label} set by name: '
                f'{prop.PropertyID} {prop.Name} {original!r}->{prop.Value!r}'
            )
        except Exception as exc:
            print(
                f'[DEBUG] WIA {label} not applied by name to '
                f'{getattr(prop, "Name", "<unknown>")}: {exc}'
            )

    if not applied:
        print(f'[DEBUG] WIA no named properties matched for {label}')
    return applied


def disable_wia_auto_enhancements(item):
    """
    WIA drivers expose enhancement controls inconsistently. Standard properties
    cover resolution/bit depth/brightness/contrast; this best-effort pass catches
    vendor-specific names like "Auto Deskew", "Sharpen", or "Descreen".
    """
    zero_names = (
        'auto',
        'deskew',
        'skew',
        'rotate',
        'crop',
        'border',
        'detect',
        'enhance',
        'enhancement',
        'sharpen',
        'sharpness',
        'descreen',
        'moire',
        'filter',
        'background',
        'threshold',
        'exposure',
        'gamma',
    )
    for fragment in zero_names:
        set_wia_property_by_name(
            item,
            (fragment,),
            0,
            f'disable {fragment}',
        )


def configure_wia_flatbed_item(item, dpi=300):
    """
    Configure WIA scanner for full-bed flatbed capture.

    This version avoids hardcoding one scanner size.
    It uses the scanner driver's maximum supported extent when available.
    """
    log_wia_properties(item)

    x_dpi = set_wia_property(
        item,
        WIA_X_RESOLUTION,
        dpi,
        'horizontal resolution'
    )

    y_dpi = set_wia_property(
        item,
        WIA_Y_RESOLUTION,
        dpi,
        'vertical resolution'
    )

    x_dpi = x_dpi or dpi
    y_dpi = y_dpi or dpi

    set_wia_property(item, WIA_DATA_TYPE, WIA_DATA_GRAYSCALE, 'data type')
    set_wia_property(item, WIA_BITS_PER_PIXEL, 8, 'bits per pixel')
    set_wia_property(item, WIA_BRIGHTNESS, 0, 'brightness')
    set_wia_property(item, WIA_CONTRAST, 0, 'contrast')
    disable_wia_auto_enhancements(item)

    set_wia_property(item, WIA_X_POSITION, 0, 'x position')
    set_wia_property(item, WIA_Y_POSITION, 0, 'y position')

    x_extent_prop = get_wia_property(item, prop_id=WIA_X_EXTENT)
    y_extent_prop = get_wia_property(item, prop_id=WIA_Y_EXTENT)

    if x_extent_prop is not None and getattr(x_extent_prop, 'SubTypeMax', None):
        set_wia_property(
            item,
            WIA_X_EXTENT,
            x_extent_prop.SubTypeMax,
            'x extent'
        )
    else:
        target_x = int(WIA_FULL_BED_INCHES[0] * x_dpi)
        set_wia_property(item, WIA_X_EXTENT, target_x, 'x extent')

    if y_extent_prop is not None and getattr(y_extent_prop, 'SubTypeMax', None):
        set_wia_property(
            item,
            WIA_Y_EXTENT,
            y_extent_prop.SubTypeMax,
            'y extent'
        )
    else:
        target_y = int(WIA_FULL_BED_INCHES[1] * y_dpi)
        set_wia_property(item, WIA_Y_EXTENT, target_y, 'y extent')


@app.route('/<path:path>')
def serve_frontend(path):
    if path.startswith('api/'):
        return jsonify({'error': 'Not found'}), 404

    requested_file = FRONTEND_DIST_DIR / path
    if requested_file.exists() and requested_file.is_file():
        return send_from_directory(FRONTEND_DIST_DIR, path)

    if (FRONTEND_DIST_DIR / 'index.html').exists():
        return send_from_directory(FRONTEND_DIST_DIR, 'index.html')

    return jsonify({"app": "LabScan", "status": "running"}), 404


if __name__ == '__main__':
    # Required for multiprocessing (decode worker process pool -- see
    # run_scan) to work correctly in a PyInstaller-frozen executable on
    # Windows. Must be the first thing called under this guard, per the
    # multiprocessing docs -- without it, each spawned worker process can
    # re-run the whole frozen app's startup and spawn its own workers
    # recursively instead of running as a plain worker.
    multiprocessing.freeze_support()
    app.run(host='127.0.0.1', port=5000, debug=False)
