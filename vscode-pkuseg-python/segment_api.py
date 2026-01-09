import sys
import json
import os

# Add the current directory to sys.path so we can find pkuseg
current_dir = os.path.dirname(os.path.abspath(__file__))
sys.path.append(current_dir)

import pkuseg

def main():
    try:
        # Initialize
        seg = pkuseg.pkuseg(model_name='news')
        print("READY", flush=True)

        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                data = json.loads(line)
                texts = data.get("texts", [])
                results = []
                for text in texts:
                    results.append(seg.cut(text))
                print(json.dumps(results), flush=True)
            except Exception as e:
                # Send error as a list to avoid breaking the expected type if possible, 
                # or just a special error object.
                print(json.dumps({"error": str(e)}), flush=True)
    except Exception as e:
        print(f"Init Error: {str(e)}", file=sys.stderr)

if __name__ == '__main__':
    main()
