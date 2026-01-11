
import sys
import os

# Add the current directory to sys.path so we can find pkuseg
current_dir = os.path.join(os.getcwd(), 'vscode-pkuseg-python')
sys.path.append(current_dir)

import pkuseg

def main():
    seg = pkuseg.pkuseg(model_name='news')
    
    texts = ["apple", "banana", "有偿家教", "apple", "", "apple", "", "有偿家教"]
    results = []
    for t in texts:
        results.append(seg.cut(t))
    print(results)

if __name__ == '__main__':
    main()
