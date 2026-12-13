#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""fig_extract_batch.py — 批量抽内嵌图（路径写死在源码里，避开 PowerShell 引号问题）"""
import sys, os, json, io, contextlib
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fig_extract_images as M

T = 'papers\\Theory\\'
P = 'papers\\Pseudomagnetic fields赝磁场 in square lattices\\'
PDFS = [
    T + 'Correspondence between Winding Numbers and Skin Modes in Non-Hermitian Systems PhysRevLett.125.126402.pdf',
    T + 'Edge States and Topological Invariants of Non-Hermitian Systems PhysRevLett.121.086803.pdf',
    T + 'Non-Hermitian Boundary Modes and Topology PhysRevLett.124.056802.pdf',
    T + 'Topological Origin of Non-Hermitian Skin Effects PhysRevLett.124.086801.pdf',
    T + 'Universal Platform of Point-Gap Topological Phases from Topological Materials PhysRevLett.131.256602.pdf',
    T + 'Topological Acoustics PhysRevLett.114.114301.pdf',
    P + 'Sonic Landau Levels and Synthetic Gauge Fields in Mechanical Metamaterials PhysRevLett.119.195502.pdf',
    P + 'Strain-Induced Gauge Field and Landau Levels in Acoustic Structures PhysRevLett.118.194301.pdf',
]

rows = []
for pdf in PDFS:
    if not os.path.exists(pdf):
        rows.append({'pdf': pdf, 'error': 'NOT_FOUND'})
        continue
    sys.argv = ['fig_extract_images.py', pdf, '--out', r'kb_store']
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            M.main()
        d = json.loads(buf.getvalue())
        rows.append({
            'doc_id': d['doc_id'], 'pages': d['pages'],
            'raw': d['raw_images'], 'kept': d['kept'],
            'small': d['dropped_small'], 'fullpage': d['dropped_fullpage'],
            'dupe': d['dropped_dupe'], 'errors': len(d.get('errors', [])),
            'sizes': [f['px'] for f in d['files']][:6],
            'name': os.path.basename(pdf)[:60],
        })
    except Exception as e:
        rows.append({'pdf': os.path.basename(pdf)[:60], 'error': f'{type(e).__name__}: {e}'})

tot_raw = sum(r.get('raw', 0) for r in rows)
tot_kept = sum(r.get('kept', 0) for r in rows)
print(json.dumps({'rows': rows, 'total_raw': tot_raw, 'total_kept': tot_kept}, ensure_ascii=False, indent=1))
