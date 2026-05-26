import time
import random
import threading
import os
import tempfile
import json
import csv
import re
from io import StringIO
from datetime import datetime
from pathlib import Path
from urllib.parse import quote

import requests
from flask import Flask, jsonify, request
from flask_cors import CORS

app = Flask(__name__)
CORS(app)


@app.route('/')
def home():
    return "My name jeff"


@app.route('/api/scanners')
def get_scanners():
    scanners = []

    # Try TWAIN first
    try:
        import twain
        sm = twain.SourceManager(0)
        twain_scanners = sm.GetSourceList()
        sm.destroy()
        if twain_scanners:
            scanners.extend(f'TWAIN: {name}' for name in twain_scanners)
    except Exception:
        pass

    # Try WIA
    try:
        import win32com.client
        import pythoncom
        pythoncom.CoInitialize()
        wia = win32com.client.Dispatch('WIA.DeviceManager')
        for device in wia.DeviceInfos:
            if device.Type == 1:
                scanners.append(f"WIA: {device.Properties('Name').Value}")
        pythoncom.CoUninitialize()
    except Exception:
        pass

    if not scanners:
        scanners = ['Demo Scanner — No physical scanner detected']

    return jsonify({'scanners': scanners})


scan_state = {
    'running': False,
    'progress': 0,
    'message': '',
    'results': [],
    'done': False,
}

_dynamsoft_cvr = None
_dynamsoft_error = None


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
                  'message': f'Received scanner name: "{scanner_name}"', 'results': [], 'done': False}

    thread = threading.Thread(target=run_scan, args=(
        rows, cols, row_labels, scanner_name))
    thread.daemon = True
    thread.start()

    return jsonify({'success': True})


@app.route('/api/scan/progress')
def scan_progress():
    return jsonify(scan_state)


# ── Image preprocessing (ported from dmscanlib's Image::applyFilters) ──────────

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


def decode_well(well_gray_np):
    """
    Decode a single well image (grayscale numpy array).
    Mirrors dmscanlib's two-attempt strategy:
      1st attempt — full resolution
      2nd attempt — scaled down (shrink+1), helps when the barcode is large
                    relative to the crop window
    Returns the decoded string or None.
    """
    from pylibdmtx.pylibdmtx import decode as dmtx_decode
    from PIL import Image as PILImage
    import cv2

    processed = preprocess_well(well_gray_np)
    clahe = cv2.createCLAHE(
        clipLimit=2.0, tileGridSize=(4, 4)).apply(well_gray_np)
    _, otsu = cv2.threshold(well_gray_np, 0, 255,
                            cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    attempts = [well_gray_np, processed, clahe, otsu]

    # Attempt 2 — scale to 75 % (dmscanlib's shrink+1 fallback)
    h, w = processed.shape
    for image in (well_gray_np, processed, clahe):
        attempts.append(cv2.resize(image, (max(1, int(w * 0.75)), max(1, int(h * 0.75))),
                                   interpolation=cv2.INTER_AREA))
        attempts.append(cv2.resize(image, (max(1, int(w * 1.5)), max(1, int(h * 1.5))),
                                   interpolation=cv2.INTER_CUBIC))

    rotations = {
        90: cv2.ROTATE_90_CLOCKWISE,
        180: cv2.ROTATE_180,
        270: cv2.ROTATE_90_COUNTERCLOCKWISE,
    }
    for attempt in attempts:
        for angle in (0, 90, 180, 270):
            candidate = attempt if angle == 0 else cv2.rotate(
                attempt, rotations[angle])
            results = dmtx_decode(PILImage.fromarray(candidate),
                                  timeout=250, max_count=1)
            if results:
                return results[0].data.decode('utf-8').strip()

    return None


# ── Plate detection & well-grid extraction ─────────────────────────────────────

def get_dynamsoft_reader():
    """
    Return a cached Dynamsoft CaptureVisionRouter, or None when the SDK/license
    is not configured. Set DYNAMSOFT_LICENSE_KEY before starting Flask, or save
    it to the Windows User environment.
    """
    global _dynamsoft_cvr, _dynamsoft_error

    if _dynamsoft_cvr is not None:
        return _dynamsoft_cvr
    if _dynamsoft_error is not None:
        return None

    license_key = get_configured_env_var('DYNAMSOFT_LICENSE_KEY')
    if not license_key:
        print('[DEBUG] Dynamsoft disabled: DYNAMSOFT_LICENSE_KEY is not set')
        return None

    try:
        from dynamsoft_barcode_reader_bundle import (
            CaptureVisionRouter,
            EnumErrorCode,
            LicenseManager,
        )

        error_code, error_message = LicenseManager.init_license(license_key)
        ok_code = getattr(EnumErrorCode.EC_OK, 'value', EnumErrorCode.EC_OK)
        if error_code not in (ok_code, EnumErrorCode.EC_OK):
            _dynamsoft_error = f'license error {error_code}: {error_message}'
            print(f'[DEBUG] Dynamsoft disabled: {_dynamsoft_error}')
            return None

        _dynamsoft_cvr = CaptureVisionRouter()
        print('[DEBUG] Dynamsoft barcode reader enabled')
        return _dynamsoft_cvr
    except Exception as exc:
        _dynamsoft_error = str(exc)
        print(f'[DEBUG] Dynamsoft disabled: {_dynamsoft_error}')
        return None


def get_dynamsoft_item_text(item):
    for attr in ('get_text', 'get_text_result', 'get_barcode_text'):
        method = getattr(item, attr, None)
        if callable(method):
            text = method()
            if text:
                return str(text).strip()

    text = getattr(item, 'text', None) or getattr(item, 'barcode_text', None)
    return str(text).strip() if text else None


def get_dynamsoft_item_center(item):
    location = None
    method = getattr(item, 'get_location', None)
    if callable(method):
        location = method()
    location = location or getattr(item, 'location', None)
    if location is None:
        return None

    points = getattr(location, 'points', None)
    if points is None and isinstance(location, dict):
        points = location.get('points')
    if not points:
        return None

    coords = []
    for point in points:
        if isinstance(point, dict):
            coords.append((float(point.get('x', 0)), float(point.get('y', 0))))
        elif hasattr(point, 'x') and hasattr(point, 'y'):
            coords.append((float(point.x), float(point.y)))
        else:
            coords.append((float(point[0]), float(point[1])))

    if not coords:
        return None
    return (
        sum(point[0] for point in coords) / len(coords),
        sum(point[1] for point in coords) / len(coords),
    )


def capture_dynamsoft_items(cvr, image_path):
    from dynamsoft_barcode_reader_bundle import EnumPresetTemplate

    result = cvr.capture(image_path, EnumPresetTemplate.PT_READ_BARCODES.value)
    method = getattr(result, 'get_items', None)
    if callable(method):
        return method() or []

    items = getattr(result, 'items', None)
    return items or []


def decode_plate_with_dynamsoft(plate_np, rows, cols, barcode_layout=None):
    cvr = get_dynamsoft_reader()
    if cvr is None:
        return {}

    import cv2

    image_path = os.path.join(tempfile.gettempdir(),
                              'labscan_dynamsoft_plate.png')
    cv2.imwrite(image_path, plate_np)

    try:
        items = capture_dynamsoft_items(cvr, image_path)
    except Exception as exc:
        print(f'[DEBUG] Dynamsoft plate decode failed: {exc}')
        return {}

    decoded = []
    for item in items:
        text = get_dynamsoft_item_text(item)
        center = get_dynamsoft_item_center(item)
        if text and center:
            decoded.append((center[0], center[1], text))

    if not decoded:
        return {}

    if barcode_layout:
        anchors = {
            position: ((rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2)
            for position, rect in barcode_layout.items()
        }
        layout = {}
        for x, y, text in sorted(decoded, key=lambda item: item[1]):
            remaining = {
                position: anchor
                for position, anchor in anchors.items()
                if position not in layout
            }
            if not remaining:
                break
            position = min(
                remaining,
                key=lambda key: ((remaining[key][0] - x) ** 2
                                 + (remaining[key][1] - y) ** 2),
            )
            layout[position] = text

        print(
            f'[DEBUG] Dynamsoft decoded {len(layout)} barcodes from whole plate')
        return layout

    decoded = sorted(decoded, key=lambda item: (
        item[1], item[0]))[:rows * cols]
    layout = {}
    for row_idx in range(rows):
        row = sorted(decoded[row_idx * cols:(row_idx + 1) * cols],
                     key=lambda item: item[0])
        for col_idx, item in enumerate(row):
            if col_idx < cols:
                layout[(row_idx, col_idx)] = item[2]

    print(f'[DEBUG] Dynamsoft decoded {len(layout)} barcodes from whole plate')
    return layout


def decode_crop_with_dynamsoft(crop_np):
    cvr = get_dynamsoft_reader()
    if cvr is None:
        return None

    import cv2

    fd, image_path = tempfile.mkstemp(
        prefix='labscan_dynamsoft_crop_', suffix='.png')
    os.close(fd)
    try:
        cv2.imwrite(image_path, crop_np)
        items = capture_dynamsoft_items(cvr, image_path)
        for item in items:
            text = get_dynamsoft_item_text(item)
            if text:
                return text
    except Exception as exc:
        print(f'[DEBUG] Dynamsoft crop decode failed: {exc}')
    finally:
        try:
            os.remove(image_path)
        except OSError:
            pass

    return None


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


# ── Main scan worker ───────────────────────────────────────────────────────────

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


def run_scan(rows, cols, row_labels, scanner_name=''):
    global scan_state
    total_wells = rows * cols
    results = []
    clipped_positions = []

    try:
        # ── Capture image from physical scanner (if available) ────────────────
        print(f"[DEBUG] scanner_name received: '{scanner_name}'")

        image_path = None
        if scanner_name and 'Demo' not in scanner_name:
            scan_state['message'] = 'Capturing image from scanner...'
            print("[DEBUG] Attempting WIA capture...")

            try:
                image_path = capture_image(scanner_name)
                print(f"[DEBUG] image_path = {image_path}")

                scan_state['message'] = 'Image captured — preparing plate...'
            except Exception as e:
                print(f"[DEBUG] Scanner error: {e}")

                scan_state['message'] = f'Scanner error: {str(e)} — falling back to demo'
                image_path = None
        else:
            print("[DEBUG] Skipped capture — running in demo mode")

        # ── Pre-process the plate image once (not per well) ───────────────────
        plate_np = None
        barcode_layout = None
        dynamsoft_results = {}
        if image_path:
            try:
                print("[DEBUG] Running prepare_plate...")

                plate_np = prepare_plate(image_path, rows, cols)
                print(f"[DEBUG] plate_np shape: {plate_np.shape}")
                plate_np = normalize_plate_for_decoding(plate_np)
                barcode_layout = detect_barcode_layout(plate_np, rows, cols)
                clipped_positions = find_edge_clipped_positions(
                    plate_np, rows, cols, row_labels, barcode_layout)
                if clipped_positions:
                    print('[DEBUG] barcode crops touch image edge: '
                          + ', '.join(clipped_positions[:24]))
                dynamsoft_results = decode_plate_with_dynamsoft(
                    plate_np, rows, cols, barcode_layout)
                import cv2
                cv2.imwrite(
                    r'C:\Users\devhp\AppData\Local\Temp\labscan_plate_debug.png', plate_np)
                debug = draw_grid_debug(plate_np, rows, cols, barcode_layout)
                cv2.imwrite(
                    r'C:\Users\devhp\AppData\Local\Temp\labscan_grid_debug.png', debug)
                print("[DEBUG] Saved debug images to Temp folder")
                scan_state['message'] = 'Plate ready — decoding wells...'
            except Exception as e:
                print(f"[DEBUG] prepare_plate error: {e}")

                scan_state['message'] = f'Plate prep error: {str(e)} — falling back to demo'
                plate_np = None

                # ── TEMPORARY DEBUG — remove after tuning ──────────────
        if plate_np is not None:
            import cv2
            debug = draw_grid_debug(plate_np, rows, cols, barcode_layout)
            cv2.imwrite(r'C:\labscan_grid_debug.png', debug)
        # ── END DEBUG ───────────────────────────────────────────

        # ── Decode each well ──────────────────────────────────────────────────
        for row_idx in range(rows):
            for col_idx in range(cols):
                position = f"{row_labels[row_idx]}{col_idx + 1}"
                well_num = row_idx * cols + col_idx

                scan_state['message'] = f'Decoding {position}...'
                scan_state['progress'] = int((well_num / total_wells) * 100)

                if plate_np is not None:
                    # ── Real decode path ──────────────────────────────────────
                    try:
                        barcode = dynamsoft_results.get((row_idx, col_idx))
                        if not barcode:
                            well_crop = crop_well(
                                plate_np, row_idx, col_idx, rows, cols, barcode_layout)
                            barcode = (
                                decode_crop_with_dynamsoft(well_crop)
                                or decode_well(well_crop)
                            )

                        if barcode:
                            result = {
                                'position': position,
                                'row': row_idx,
                                'col': col_idx,
                                'status': 'success',
                                'barcode': barcode,
                                'sampleName': f'Sample {barcode}',
                                'sampleType': 'Unknown',
                            }
                        else:
                            result = {
                                'position': position,
                                'row': row_idx,
                                'col': col_idx,
                                'status': 'error',
                                'barcode': None,
                                'sampleName': None,
                                'sampleType': None,
                            }

                    except Exception as e:
                        result = {
                            'position': position,
                            'row': row_idx,
                            'col': col_idx,
                            'status': 'error',
                            'barcode': None,
                            'sampleName': None,
                            'sampleType': None,
                        }

                else:
                    # ── Demo mode — generate fake data ────────────────────────
                    time.sleep(0.05)
                    rand = random.random()
                    if rand < 0.05:
                        result = {
                            'position': position, 'row': row_idx, 'col': col_idx,
                            'status': 'empty', 'barcode': None,
                            'sampleName': None, 'sampleType': None,
                        }
                    elif rand < 0.15:
                        result = {
                            'position': position, 'row': row_idx, 'col': col_idx,
                            'status': 'error', 'barcode': None,
                            'sampleName': None, 'sampleType': None,
                        }
                    else:
                        barcode = f'SMP-{str(well_num + 1).zfill(4)}'
                        result = {
                            'position': position, 'row': row_idx, 'col': col_idx,
                            'status': 'success', 'barcode': barcode,
                            'sampleName': f'Sample {barcode}',
                            'sampleType': ['Cell Line', 'Blood Serum',
                                           'Tissue Extract', 'Compound'][well_num % 4],
                        }

                results.append(result)
                scan_state['results'] = results

        scan_state['progress'] = 100
        scan_state['done'] = True
        success_count = len([r for r in results if r['status'] == 'success'])
        scan_state['message'] = (
            f'Scan complete! {success_count} of {total_wells} barcodes read.'
        )
        if clipped_positions:
            scan_state['message'] += (
                ' Warning: some barcode crops touch the scan image edge; '
                'the plate may be clipped by the scanner or driver auto-crop.'
            )

    except Exception as e:
        scan_state['done'] = True
        scan_state['message'] = f'Error: {str(e)}'


# ── Export endpoints ───────────────────────────────────────────────────────────
# ── Solid/export helpers ──────────────────────────────────────────────────────
def upload_file_to_solid(file_url, content, content_type, access_token=None):
    """
    Upload or overwrite one file in a Solid Pod using HTTP PUT.

    Important:
    - This simple version is best for early testing.
    - For private Pods, you may need Solid-OIDC/DPoP authentication.
    - access_token is included here as a placeholder for authenticated uploads.
    """
    headers = {
        "Content-Type": content_type,
    }

    if access_token:
        headers["Authorization"] = f"Bearer {access_token}"

    response = requests.put(
        file_url,
        data=content.encode("utf-8") if isinstance(content, str) else content,
        headers=headers,
        timeout=20,
    )

    response.raise_for_status()
    return file_url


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
    """
    output = StringIO()
    writer = csv.writer(output)

    writer.writerow(["Well", "Status", "Barcode",
                    "Sample Name", "Sample Type"])

    for r in results:
        writer.writerow([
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


def build_scan_metadata(project, scanner_name, csv_url=None, json_url=None):
    """
    Create a small metadata object for traceability.
    This is useful for Solid, PyLabRobot, BioBank, or future integrations.
    """
    return {
        "project": project,
        "scanner": scanner_name,
        "createdAt": datetime.utcnow().isoformat() + "Z",
        "csvFileUrl": csv_url,
        "jsonFileUrl": json_url,
        "system": "Flatbed 96-well plate scanner",
        "storageLayer": "Solid Pod",
    }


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


@app.route('/api/solid/upload', methods=['POST'])
def upload_scan_to_solid():
    data = request.json

    results = data.get('results', [])
    project = data.get('projectName', 'scan')
    scanner_name = data.get('scanner', None)
    solid_container_url = data.get('solidContainerUrl', '').strip()
    access_token = data.get('accessToken', None)

    if not results:
        return jsonify({
            "success": False,
            "error": "No scan results were provided."
        }), 400

    if not solid_container_url:
        return jsonify({
            "success": False,
            "error": "No Solid container URL was provided."
        }), 400

    if not solid_container_url.endswith("/"):
        solid_container_url += "/"

    base_name = safe_filename(project)

    csv_filename = f"{base_name}_results.csv"
    json_filename = f"{base_name}_results.json"
    metadata_filename = f"{base_name}_metadata.json"

    csv_url = solid_container_url + quote(csv_filename)
    json_url = solid_container_url + quote(json_filename)
    metadata_url = solid_container_url + quote(metadata_filename)

    csv_content = scan_result_to_csv(results)

    json_object = scan_result_to_json(
        project,
        results,
        scanner_name=scanner_name
    )
    json_content = json.dumps(json_object, indent=2)

    try:
        uploaded_csv_url = upload_file_to_solid(
            csv_url,
            csv_content,
            "text/csv",
            access_token=access_token
        )

        uploaded_json_url = upload_file_to_solid(
            json_url,
            json_content,
            "application/json",
            access_token=access_token
        )

        metadata = build_scan_metadata(
            project=project,
            scanner_name=scanner_name,
            csv_url=uploaded_csv_url,
            json_url=uploaded_json_url
        )

        uploaded_metadata_url = upload_file_to_solid(
            metadata_url,
            json.dumps(metadata, indent=2),
            "application/json",
            access_token=access_token
        )

        return jsonify({
            "success": True,
            "message": "Scan results uploaded to Solid Pod.",
            "files": {
                "csv": uploaded_csv_url,
                "json": uploaded_json_url,
                "metadata": uploaded_metadata_url,
            }
        })

    except requests.exceptions.RequestException as exc:
        return jsonify({
            "success": False,
            "error": f"Solid upload failed: {str(exc)}"
        }), 500


# ── WIA scanner capture ────────────────────────────────────────────────────────

def capture_image(scanner_name):
    errors = []
    driver, _, device_name = scanner_name.partition(': ')

    if driver == 'WIA' and device_name:
        return capture_image_wia(device_name)
    if driver == 'TWAIN' and device_name:
        return capture_image_twain(device_name)

    try:
        return capture_image_wia(scanner_name)
    except Exception as exc:
        errors.append(f'WIA: {exc}')

    try:
        return capture_image_twain(scanner_name)
    except Exception as exc:
        errors.append(f'TWAIN: {exc}')

    raise Exception('Scanner capture failed. ' + ' | '.join(errors))


def capture_image_twain(scanner_name):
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

        twain_settings = (
            (constants.ICAP_UNITS, constants.TWTY_UINT16, constants.TWUN_INCHES),
            (constants.ICAP_PIXELTYPE, constants.TWTY_UINT16, constants.TWPT_GRAY),
            (constants.ICAP_BITDEPTH, constants.TWTY_UINT16, 8),
            (constants.ICAP_XRESOLUTION, constants.TWTY_FIX32, 600),
            (constants.ICAP_YRESOLUTION, constants.TWTY_FIX32, 600),
            (constants.ICAP_AUTOMATICBORDERDETECTION, constants.TWTY_BOOL, False),
            (constants.ICAP_AUTOMATICDESKEW, constants.TWTY_BOOL, False),
            (constants.ICAP_AUTOMATICROTATE, constants.TWTY_BOOL, False),
            (constants.ICAP_AUTOMATICCROPUSESFRAME, constants.TWTY_BOOL, False),
            (constants.ICAP_AUTOSIZE, constants.TWTY_UINT16, constants.TWAS_NONE),
        )
        for cap, cap_type, value in twain_settings:
            try:
                source.set_capability(cap, cap_type, value)
            except Exception as exc:
                print(f'[DEBUG] TWAIN capability {cap} not applied: {exc}')

        output_path = os.path.join(
            tempfile.gettempdir(), 'labscan_plate_twain.bmp')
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


def capture_image_wia(scanner_name):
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

        configure_wia_flatbed_item(item)

        wia_format = "{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}"  # BMP
        image = item.Transfer(wia_format)

        output_path = os.path.join(tempfile.gettempdir(), 'labscan_plate.bmp')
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
WIA_FULL_BED_INCHES = (8.5, 11.7)


def get_wia_property(item, prop_id=None, prop_name=None):
    for prop in item.Properties:
        if prop_id is not None and prop.PropertyID == prop_id:
            return prop
        if prop_name and prop_name.lower() in prop.Name.lower():
            return prop
    return None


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


def configure_wia_flatbed_item(item, dpi=600):
    """
    Older WIA drivers can keep a partial preview selection as the active scan
    area. Force a full-bed rectangle so the scanner head traverses the plate.
    """
    x_dpi = set_wia_property(item, WIA_X_RESOLUTION, dpi,
                             'horizontal resolution')
    y_dpi = set_wia_property(item, WIA_Y_RESOLUTION, dpi,
                             'vertical resolution')
    x_dpi = x_dpi or dpi
    y_dpi = y_dpi or dpi

    set_wia_property(item, WIA_X_POSITION, 0, 'x position')
    set_wia_property(item, WIA_Y_POSITION, 0, 'y position')

    target_x = int(WIA_FULL_BED_INCHES[0] * x_dpi)
    target_y = int(WIA_FULL_BED_INCHES[1] * y_dpi)
    set_wia_property(item, WIA_X_EXTENT, target_x, 'x extent')
    set_wia_property(item, WIA_Y_EXTENT, target_y, 'y extent')


if __name__ == '__main__':
    app.run(debug=True, port=5000)
