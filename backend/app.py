from flask import Flask, jsonify
from flask_cors import CORS

app = Flask(__name__)
CORS(app)


@app.route('/')
def home():
    return "My name jeff"


@app.route('/test')
def test():
    return "test works"


@app.route('/api/scanners')
def get_scanners():
    # this is for demo scanner
    scanners = ['Demo Scanner -- Epson Perfection V39']
    return jsonify({'scanners': scanners})


if __name__ == '__main__':
    app.run(debug=True, port=5000)
