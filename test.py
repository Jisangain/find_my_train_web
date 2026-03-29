import json

def find_key(data, target_key, current_path=""):
    if isinstance(data, dict):
        for k, v in data.items():
            if k == target_key:
                print(f"Found {target_key} at path: {current_path}.{k}")
            find_key(v, target_key, current_path + "." + k)
    elif isinstance(data, list):
        for i, item in enumerate(data):
            find_key(item, target_key, f"{current_path}[{i}]")

with open('data.json') as f:
    d = json.load(f)

find_key(d, "711")
