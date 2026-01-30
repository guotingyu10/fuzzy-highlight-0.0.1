import sys
import json
import os
import difflib

# Add the current directory to sys.path so we can find pkuseg
current_dir = os.path.dirname(os.path.abspath(__file__))
# sys.path.append(os.path.join(current_dir, 'pkuseg-python'))
target_path = r'D:\a01\!!!\vscode-search-plugin\vscode-pkuseg-python\pkuseg-python'
if os.path.exists(target_path):
    sys.path.append(target_path)
else:
    sys.path.append(os.path.join(current_dir, 'pkuseg-python'))

try:
    import pkuseg
except Exception:
    pkuseg = None

def greedy_lcs_match(ref_text, list_text):
    # Find all common substrings >= 2 chars, greedy
    # Returns (total_matched_len, ranges)
    # ranges is list of [start, end] in ref_text
    
    total_len = 0
    ranges = []
    
    r_seq = ref_text
    l_seq = list_text
    
    while True:
        # autojunk=False is important for finding literal matches without "magic" skipping
        matcher = difflib.SequenceMatcher(None, r_seq, l_seq, autojunk=False)
        match = matcher.find_longest_match(0, len(r_seq), 0, len(l_seq))
        
        if match.size < 2:
            break
            
        # Check if match involves mask characters
        # Since we use \0 for ref and \1 for list, they shouldn't match each other.
        # But if ref has \0 and list has \0 (impossible if we use \1), no issue.
        # However, SequenceMatcher might match \0 with \0 if we used same mask.
        # We use different masks, so it's safe.
        
        ranges.append([match.a, match.a + match.size])
        total_len += match.size
        
        # Mask
        r_seq = r_seq[:match.a] + ('\0' * match.size) + r_seq[match.a + match.size:]
        # l_seq = l_seq[:match.b] + ('\1' * match.size) + l_seq[match.b + match.size:] # Don't mask list to allow reuse
            
    return total_len, ranges

def merge_intervals(ranges):
    if not ranges:
        return []
    # ranges is list of [start, end]
    ranges.sort(key=lambda x: x[0])
    merged = []
    for current in ranges:
        if not merged:
            merged.append(current)
        else:
            prev = merged[-1]
            if current[0] <= prev[1]: # Overlap or adjacent
                prev[1] = max(prev[1], current[1])
            else:
                merged.append(current)
    return merged

def main():
    try:
        seg = None
        print("READY", flush=True)

        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                data = json.loads(line)
                command = data.get("command", "segment")
                
                if command == "segment":
                    texts = data.get("texts", [])
                    results = []
                    if seg is None:
                        if pkuseg is None:
                            print(json.dumps({"error": "pkuseg not available"}), flush=True)
                            continue
                        try:
                            seg = pkuseg.pkuseg(model_name='news')
                        except Exception as e:
                            print(json.dumps({"error": f"pkuseg init failed: {str(e)}"}), flush=True)
                            continue
                    for text in texts:
                        results.append(seg.cut(text))
                    print(json.dumps(results), flush=True)
                
                elif command == "lcs_inclusion":
                    ref_lines = data.get("refLines", [])
                    list_items = data.get("listItems", []) 
                    
                    results = []
                    for i, ref_line in enumerate(ref_lines):
                        best_match = {"index": -1, "inclusion": 0, "ranges": []}
                        candidates = []
                        
                        if not ref_line:
                            results.append({**best_match, "candidates": candidates})
                            continue
                            
                        ref_len = len(ref_line)
                        if ref_len == 0:
                            results.append({**best_match, "candidates": candidates})
                            continue

                        for j, list_item in enumerate(list_items):
                            matched_len, ranges = greedy_lcs_match(ref_line, list_item)
                            candidates.append({"index": j, "matched": matched_len, "ranges": ranges})
                            
                            inclusion = matched_len / ref_len
                            
                            if inclusion > best_match["inclusion"]:
                                best_match = {"index": j, "inclusion": inclusion, "ranges": ranges}
                            elif inclusion == best_match["inclusion"]:
                                if best_match["index"] == -1 or len(list_item) > len(list_items[best_match["index"]]):
                                     best_match = {"index": j, "inclusion": inclusion, "ranges": ranges}
                        
                        results.append({**best_match, "candidates": candidates})
                    print(json.dumps(results), flush=True)
                    
            except Exception as e:
                # print(f"Error processing: {str(e)}", file=sys.stderr)
                print(json.dumps({"error": str(e)}), flush=True)
    except Exception as e:
        print(f"Init Error: {str(e)}", file=sys.stderr)

if __name__ == '__main__':
    main()
