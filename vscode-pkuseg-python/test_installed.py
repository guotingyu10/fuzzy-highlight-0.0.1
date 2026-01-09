import sys
import os

# Ensure we don't import from the source directory by accident
current_dir = os.path.dirname(os.path.abspath(__file__))
source_dir = os.path.join(current_dir, 'pkuseg-python')
if source_dir in sys.path:
    sys.path.remove(source_dir)

import pkuseg

print("pkuseg file:", pkuseg.__file__)

try:
    # Use 'news' model because 'default' model files are missing in the repo/install
    # 'news' model will be downloaded automatically
    print("Loading 'news' model (this may take a while to download)...")
    seg = pkuseg.pkuseg(model_name='news')
    text = seg.cut('我爱北京天安门')
    print("Segmentation result:", text)
except Exception as e:
    print(f"Error: {e}")
