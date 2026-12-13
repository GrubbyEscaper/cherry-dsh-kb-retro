#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""run_fig_dry.py — 8 篇 pilot 走新版图流水线（内嵌优先 + 图注宽度定分栏），不调 VLM

输出到独立 store（G:\\kb_store_dry），不碰线上 derived/cache/figures。
"""
import sys, os, json, shutil
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fig_pipeline as F

STORE = r'kb_store'
REAL = r'kb_store'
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

# md 索引：与 figure-curator server.js 同规则（G:\Literature 递归，base → path）
MD_DIR = r'src'
mdmap = {}
for root, _, files in os.walk(MD_DIR):
    for f in files:
        if f.lower().endswith('.md'):
            mdmap.setdefault(os.path.splitext(f)[0], os.path.join(root, f))

os.makedirs(os.path.join(STORE, 'staging', 'figlabels'), exist_ok=True)
if os.path.isdir(os.path.join(REAL, 'staging', 'figlabels')):
    for f in os.listdir(os.path.join(REAL, 'staging', 'figlabels')):
        shutil.copy2(os.path.join(REAL, 'staging', 'figlabels', f),
                     os.path.join(STORE, 'staging', 'figlabels', f))

rows = []
for pdf in PDFS:
    base = os.path.splitext(os.path.basename(pdf))[0]
    md = mdmap.get(base, '')
    sys.argv = ['fig_pipeline.py', '--pdf', pdf, '--md', md, '--out', STORE,
                '--model', 'qwen3-vl-plus', '--prompt-ver', 'v3',
                '--emit-chunks', os.path.join(STORE, 'staging', 'figchunks', 'main')]
    try:
        F.main()
    except SystemExit:
        pass
    except Exception as e:
        rows.append({'doc': base[:44], 'error': f'{type(e).__name__}: {e}'})
        print('[dry] FAIL ' + base[:40], file=sys.stderr, flush=True)
        continue
    import hashlib
    did = hashlib.sha256(base.encode()).hexdigest()[:16]
    cand = sorted(f for f in os.listdir(os.path.join(STORE, 'reports'))
                  if f.endswith(did[:8] + '.json'))
    if not cand:
        rows.append({'doc': base[:44], 'error': 'no report'})
        continue
    d = json.load(open(os.path.join(STORE, 'reports', cand[-1]), encoding='utf-8'))
    rows.append({'doc': base[:44], 'doc_id': did, 'figures': d['figures'],
                 'embedded': d['crop']['embedded'], 'render': d['crop']['render'],
                 'bleed': d['crop']['prose_bleed_total'], 'labels': d['fig_labels'],
                 'md': os.path.basename(md),
                 'detail': [{'n': x['n'], 'src': x['source'], 'size': x['size'],
                             'bleed': x['prose_bleed'], 'rule': x['col_rule']} for x in d['detail']]})
    print(f"[dry] {base[:36]} figs={d['figures']} emb={d['crop']['embedded']} "
          f"bleed={d['crop']['prose_bleed_total']} labels={d['fig_labels']}",
          file=sys.stderr, flush=True)

out = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_fig_dry.json')
with open(out, 'w', encoding='utf-8') as fh:
    json.dump({'rows': rows,
               'total_figs': sum(r.get('figures', 0) for r in rows),
               'total_embedded': sum(r.get('embedded', 0) for r in rows),
               'total_bleed': sum(r.get('bleed', 0) for r in rows),
               'total_labels': sum(r.get('labels', 0) for r in rows)}, fh, ensure_ascii=False, indent=1)
print('WROTE ' + out)
