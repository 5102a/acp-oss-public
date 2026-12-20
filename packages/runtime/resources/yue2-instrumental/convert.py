"""CPU-only adapter to the upstream score converter; no inference or network."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from instrumentalize import convert_score

if __name__ == '__main__':
    request = json.load(sys.stdin)
    if set(request) != {'abc'} or not isinstance(request['abc'], str) or len(request['abc'].encode('utf-8')) > 1024 * 1024:
        raise ValueError('Expected one ABC text, at most 1 MiB')
    abc, report = convert_score(request['abc'], overlap='vocal', keep_chords=True)
    print(json.dumps({'abc': abc, 'report': report}, ensure_ascii=False))
