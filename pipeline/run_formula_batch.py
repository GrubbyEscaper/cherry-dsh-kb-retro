#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""run_formula_batch.py — 8 篇 pilot 重跑 D 通道（剔除图内标注/图注参数行）

缓存命中（sha 未变）→ 不产生 VLM 费用；本脚本只做参数拼装与汇总，
不碰 formulas 写者约定：--high-value 只写 .d.json。
"""
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import formula_restore as F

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

STORE = r'kb_store'
rows = []
for pdf in PDFS:
    sys.argv = ['formula_restore.py', pdf, '--out', STORE,
                '--high-value', '--min-ops', '2', '--max-words', '8']
    try:
        F.main()
    except SystemExit:
        pass
    except Exception as e:
        rows.append({'pdf': os.path.basename(pdf)[:44], 'error': f'{type(e).__name__}: {e}'})
        print('[batch] FAIL ' + os.path.basename(pdf)[:40], file=sys.stderr, flush=True)
        continue
    import hashlib
    base = os.path.splitext(os.path.basename(pdf))[0]
    did = hashlib.sha256(base.encode()).hexdigest()[:16]
    try:
        d = json.load(open(os.path.join(STORE, 'formulas', did + '.d.json'), encoding='utf-8'))
    except Exception:
        d = {'items': [], 'stats': {}}
    lab = {}
    lp = os.path.join(STORE, 'staging', 'figlabels', did + '.json')
    if os.path.exists(lp):
        lab = json.load(open(lp, encoding='utf-8')).get('figures', {})
    rows.append({'doc_id': did, 'doc': os.path.basename(pdf)[:44],
                 'items': len(d.get('items', [])), 'stats': d.get('stats', {}),
                 'fig_label_figs': {k: len(v.get('labels', [])) for k, v in lab.items()}})
    print(f"[batch] {did} items={len(d.get('items', []))}", file=sys.stderr, flush=True)

out = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_formula_batch.json')
with open(out, 'w', encoding='utf-8') as fh:
    json.dump({'rows': rows,
               'total_items': sum(r.get('items', 0) for r in rows),
               'total_labels': sum(sum(r.get('fig_label_figs', {}).values()) for r in rows)},
              fh, ensure_ascii=False, indent=1)
print('WROTE ' + out)
