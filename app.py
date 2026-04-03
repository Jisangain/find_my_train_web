import os
import json
import time
import urllib.request
import urllib.error
import gzip
from flask import Flask, render_template, request, jsonify, make_response

app = Flask(__name__)

# Load local data
try:
    BASE_DIR = os.path.dirname(os.path.abspath(__file__))
    data_path = os.path.join(BASE_DIR, 'data.json')
    with open(data_path, 'r', encoding='utf-8') as f:
        local_data = json.load(f)
except Exception as e:
    print(f"Error loading data.json: {e}")
    local_data = {}

CACHE_TTL = 10
train_cache = {}

@app.route('/')
def index():
    trains = local_data.get('train_names', {})
    return render_template('index.html', trains=trains)

@app.route('/api/data.json')
def get_data_json():
    json_data = json.dumps(local_data)
    accept_encoding = request.headers.get('Accept-Encoding', '')
    
    if 'gzip' in accept_encoding.lower():
        compressed_data = gzip.compress(json_data.encode('utf-8'))
        response = make_response(compressed_data)
        response.headers['Content-Encoding'] = 'gzip'
        response.headers['Content-Length'] = len(compressed_data)
    else:
        response = make_response(json_data)
        
    response.headers['Content-Type'] = 'application/json'
    response.headers['Cache-Control'] = 'public, max-age=86400'
    return response

active_trains_cache = {
    "fetch_time": 0,
    "data": None
}

@app.route('/api/activetrains')
def get_active_trains():
    current_time = time.time()
    if active_trains_cache['data'] and (current_time - active_trains_cache['fetch_time'] <= CACHE_TTL):
        return jsonify(active_trains_cache['data'])
    
    api_url = "https://findmytrain.freeddns.org/activetrains"
    try:
        req = urllib.request.Request(api_url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req) as response:
            api_data = json.loads(response.read().decode())
            active_trains_cache['fetch_time'] = current_time
            active_trains_cache['data'] = api_data
            return jsonify(api_data)
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route('/api/train/<train_id>')
def get_train(train_id):
    current_time = time.time()
    
    # Check cache
    if train_id in train_cache:
        cached_item = train_cache[train_id]
        if current_time - cached_item['fetch_time'] <= CACHE_TTL:
            # Add cache status for debugging
            response_data = cached_item['data'].copy()
            response_data['cached'] = True
            return jsonify(response_data)

    # Not in cache or expired, fetch from external API
    api_url = f"https://findmytrain.freeddns.org/current/{train_id}"
    try:
        req = urllib.request.Request(api_url, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req) as response:
            api_data = json.loads(response.read().decode())
    except Exception as e:
        return jsonify({"error": str(e)}), 500

    # api_data is like {"711": {"position": 12.9242, "timestamp": 1774764838, "is_live": false, "active_user": 0}}
    train_status = api_data.get(train_id, {})
    
    # Get local route data
    train_name = local_data.get('train_names', {}).get(train_id, f"Unknown Train ({train_id})")
    route = local_data.get('tid_to_stations', {}).get(train_id, [])
    
    # Add station locs
    sid_to_sloc = local_data.get('sid_to_sloc', {})
    
    route_details = []
    for stn_info in route:
        # structure is like ["Noakhali", 1, "06:00"]
        stn_name = stn_info[0]
        stn_day = stn_info[1]
        stn_time = stn_info[2] if len(stn_info) > 2 else ""
        latlon = sid_to_sloc.get(stn_name, [0, 0])
        route_details.append({
            "name": stn_name,
            "day": stn_day,
            "time": stn_time,
            "lat": latlon[0],
            "lon": latlon[1]
        })

    response_data = {
        "id": train_id,
        "name": train_name,
        "status": train_status,
        "route": route_details,
        "server_time": current_time,
        "cached": False
    }

    # Save to cache
    train_cache[train_id] = {
        "fetch_time": current_time,
        "data": response_data
    }

    return jsonify(response_data)

if __name__ == '__main__':
    app.run(debug=True, host='0.0.0.0', port=5000)
