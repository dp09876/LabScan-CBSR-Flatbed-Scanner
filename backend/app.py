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
    # this is for demo scanner
    scanners = ['Demo Scanner -- Epson Perfection V39']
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

    global scan_state
    scan_state = {'running': True, 'progress': 0,
                  'message': 'Starting...', 'results': [], 'done': False}

    thread = threading.Thread(target=run_demo_scan,
                              args=(rows, cols, row_labels))
    thread.daemon = True
    thread.start()

    return jsonify({'success': True})


@app.route('/api/scan/progress')
def scan_progress():
    return jsonify(scan_state)


def run_demo_scan(rows, cols, row_labels):
    global scan_state
    total_wells = rows * cols
    results = []

    for row_idx in range(rows):
        for col_idx in range(cols):
            position = f"{row_labels[row_idx]}{col_idx + 1}"
            well_num = row_idx * cols + col_idx

            scan_state['message'] = f'Decoding {position}...'
            scan_state['progress'] = int((well_num / total_wells) * 100)

            time.sleep(0.05)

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


if __name__ == '__main__':
    app.run(debug=True, port=5000)
