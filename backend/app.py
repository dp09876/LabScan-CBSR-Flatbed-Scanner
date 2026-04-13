import time
import random
import threading
from flask import Flask, jsonify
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
            scanners.extend(twain_scanners)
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
                scanners.append(device.Properties('Name').Value)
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

    thread = threading.Thread(target=run_demo_scan, args=(
        rows, cols, row_labels, scanner_name))
    thread.daemon = True
    thread.start()

    return jsonify({'success': True})


@app.route('/api/scan/progress')
def scan_progress():
    return jsonify(scan_state)


def run_demo_scan(rows, cols, row_labels, scanner_name=''):
    global scan_state
    total_wells = rows * cols
    results = []

    try:
        # Try to capture real image if scanner name is provided
        image_path = None
        if scanner_name and 'Demo' not in scanner_name:
            scan_state['message'] = 'Capturing image from scanner...'
            try:
                image_path = capture_image_wia(scanner_name)
            except Exception as e:
                scan_state['message'] = f'Scanner error: {str(e)}'
                image_path = None

        # Decode each well
        for row_idx in range(rows):
            for col_idx in range(cols):
                position = f"{row_labels[row_idx]}{col_idx + 1}"
                well_num = row_idx * cols + col_idx

                scan_state['message'] = f'Decoding {position}...'
                scan_state['progress'] = int((well_num / total_wells) * 100)

                time.sleep(0.05)

                # Try real barcode decoding if we have an image
                if image_path:
                    try:
                        from pylibdmtx.pylibdmtx import decode as dmtx_decode
                        from PIL import Image, ImageEnhance, ImageFilter
                        import numpy as np
                        import cv2

                        # Load image once on first well
                        if row_idx == 0 and col_idx == 0:
                            import builtins

                            full_img = Image.open(image_path).convert('L')
                            full_arr = np.array(full_img)
                            iw, ih = full_img.size

                            # Step 1: Find plate using contour detection
                            _, thresh = cv2.threshold(
                                full_arr.astype(
                                    np.uint8), 15, 255, cv2.THRESH_BINARY_INV
                            )
                            contours, _ = cv2.findContours(
                                thresh, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE
                            )
                            largest = max(contours, key=cv2.contourArea)
                            px, py, pw, ph = cv2.boundingRect(largest)

                            # Step 2: Detect tilt angle
                            rect = cv2.minAreaRect(largest)
                            angle = rect[2]
                            # Convert angle to actual tilt
                            if angle < -45:
                                tilt = 90 + angle
                            else:
                                tilt = angle

                            # Step 3: Crop and deskew plate
                            margin = 30
                            plate = full_img.crop((
                                px - margin, py - margin,
                                px + pw + margin, py + ph + margin
                            ))
                            if abs(tilt) > 0.3:
                                plate = plate.rotate(-tilt,
                                                     expand=False, fillcolor=0)
                            plate = plate.crop(
                                (margin, margin, pw + margin, ph + margin))

                            # Step 4: Detect orientation using A1 notch
                            # The notch corner will be slightly brighter (cut exposes lighter material)
                            pa = np.array(plate)
                            cs = 150  # corner sample size
                            tl = pa[:cs, :cs].mean()
                            tr = pa[:cs, -cs:].mean()
                            bl = pa[-cs:, :cs].mean()
                            br = pa[-cs:, -cs:].mean()

                            # A1 notch is at the brightest corner
                            corners = {'TL': tl, 'TR': tr, 'BL': bl, 'BR': br}
                            notch = max(corners, key=corners.get)

                            # Rotate plate so A1 notch is at top-left
                            if notch == 'TR':
                                plate = plate.rotate(90, expand=True)
                            elif notch == 'BR':
                                plate = plate.rotate(180, expand=True)
                            elif notch == 'BL':
                                plate = plate.rotate(270, expand=True)
                            # TL = already correct, no rotation needed

                            builtins.labscan_plate = plate
                            builtins.labscan_cols = cols
                            builtins.labscan_rows = rows

                        # Get stored plate
                        plate = builtins.labscan_plate
                        pw, ph = plate.size

                        # Step 5: Calculate well positions
                        # Skip plate frame border (~4% each side)
                        frame_x = int(pw * 0.04)
                        frame_y = int(ph * 0.03)
                        inner_w = pw - 2 * frame_x
                        inner_h = ph - 2 * frame_y
                        cell_w = inner_w / cols
                        cell_h = inner_h / rows

                        # Step 6: Crop individual well with padding
                        pad = 0.15
                        x1 = int(frame_x + col_idx * cell_w + cell_w * pad)
                        y1 = int(frame_y + row_idx * cell_h + cell_h * pad)
                        x2 = int(frame_x + (col_idx + 1)
                                 * cell_w - cell_w * pad)
                        y2 = int(frame_y + (row_idx + 1)
                                 * cell_h - cell_h * pad)

                        well_img = plate.crop((x1, y1, x2, y2))

                        # Step 7: Enhance for barcode reading
                        well_img = ImageEnhance.Contrast(well_img).enhance(3.0)
                        well_img = ImageEnhance.Brightness(
                            well_img).enhance(1.5)
                        well_img = well_img.filter(ImageFilter.SHARPEN)

                        # Step 8: Decode — try original orientation first, then rotations
                        decoded = dmtx_decode(well_img)
                        if not decoded:
                            for angle in [90, 180, 270]:
                                decoded = dmtx_decode(well_img.rotate(angle))
                                if decoded:
                                    break

                        if decoded:
                            barcode = decoded[0].data.decode('utf-8').strip()
                            result = {
                                'position': position, 'row': row_idx, 'col': col_idx,
                                'status': 'success', 'barcode': barcode,
                                'sampleName': f'Sample {barcode}',
                                'sampleType': 'Unknown',
                            }
                        else:
                            result = {
                                'position': position, 'row': row_idx, 'col': col_idx,
                                'status': 'error', 'barcode': None,
                                'sampleName': None, 'sampleType': None,
                            }

                    except Exception as e:
                        result = {
                            'position': position, 'row': row_idx, 'col': col_idx,
                            'status': 'error', 'barcode': None,
                            'sampleName': None, 'sampleType': None,
                        }

                else:
                    # Demo mode — generate fake data
                    rand = random.random()
                    if rand < 0.05:
                        result = {'position': position, 'row': row_idx, 'col': col_idx,
                                  'status': 'empty', 'barcode': None, 'sampleName': None, 'sampleType': None}
                    elif rand < 0.15:
                        result = {'position': position, 'row': row_idx, 'col': col_idx,
                                  'status': 'error', 'barcode': None, 'sampleName': None, 'sampleType': None}
                    else:
                        barcode = f'SMP-{str(well_num + 1).zfill(4)}'
                        result = {
                            'position': position, 'row': row_idx, 'col': col_idx,
                            'status': 'success', 'barcode': barcode,
                            'sampleName': f'Sample {barcode}',
                            'sampleType': ['Cell Line', 'Blood Serum', 'Tissue Extract', 'Compound'][well_num % 4],
                        }

                results.append(result)
                scan_state['results'] = results

        scan_state['progress'] = 100
        scan_state['done'] = True
        scan_state['message'] = 'Scan complete!'

    except Exception as e:
        scan_state['done'] = True
        scan_state['message'] = f'Error: {str(e)}'


@app.route('/api/export/csv', methods=['POST'])
def export_csv():
    from flask import request
    data = request.json
    results = data.get('results', [])
    project = data.get('projectName', 'scan')

    headers = ['Well', 'Status', 'Barcode', 'Sample Name', 'Sample Type']
    rows = [[
        r.get('position', ''),
        r.get('status', ''),
        r.get('barcode') or '',
        r.get('sampleName') or '',
        r.get('sampleType') or '',
    ] for r in results]

    csv_lines = [','.join(f'"{v}"' for v in row) for row in [headers] + rows]
    return jsonify({'content': '\n'.join(csv_lines), 'filename': f'{project}_results.csv'})


@app.route('/api/export/json', methods=['POST'])
def export_json():
    from flask import request
    from datetime import datetime
    data = request.json
    results = data.get('results', [])
    project = data.get('projectName', 'scan')

    output = {
        'project': project,
        'scanDate': datetime.utcnow().isoformat() + 'Z',
        'summary': {
            'total': len(results),
            'decoded': sum(1 for r in results if r.get('status') == 'success'),
            'errors': sum(1 for r in results if r.get('status') == 'error'),
            'empty': sum(1 for r in results if r.get('status') == 'empty'),
        },
        'wells': results
    }
    return jsonify(output)


def capture_image_wia(scanner_name):
    import win32com.client
    import pythoncom
    import tempfile
    import os

    pythoncom.CoInitialize()

    wia = win32com.client.Dispatch('WIA.DeviceManager')

    # Find the scanner by name
    device = None
    for d in wia.DeviceInfos:
        if scanner_name in d.Properties('Name').Value:
            device = d.Connect()
            break

    if not device:
        raise Exception(f'Scanner not found: {scanner_name}')

    # Get the scan item
    item = device.Items(1)

    # Set resolution to 600 DPI
    for prop in item.Properties:
        if 'Horizontal Resolution' in prop.Name:
            prop.Value = 600
        if 'Vertical Resolution' in prop.Name:
            prop.Value = 600

    # Transfer the image
    wia_format = "{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}"  # BMP format
    image = item.Transfer(wia_format)

    # Save to temp file
    output_path = os.path.join(tempfile.gettempdir(), 'labscan_plate.bmp')
    if os.path.exists(output_path):
        os.remove(output_path)

    image.SaveFile(output_path)

    pythoncom.CoUninitialize()

    if os.path.exists(output_path):
        return output_path
    else:
        raise Exception('Image file was not saved correctly')


if __name__ == '__main__':
    app.run(debug=True, port=5000)
