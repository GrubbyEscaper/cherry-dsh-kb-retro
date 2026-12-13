#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""run_apply_batch.py — 用 D 子集回填 8 篇 pilot 的正文切块，产出 staging/pdfchunks_fixed_D"""
import sys, os, json, argparse
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import formula_apply as A

DOCS = ['7d57d54c4e6ea0c6', '247d82a8e054d285', 'd472fcff81ef8068', '291e8c84e1ea2fbc',
        'f366f4aa00986d93', '6df6640064fa4e10', '871855105a7e80e2', 'd33ef65ed4a0db50']

ns = argparse.Namespace(doc_id='', store=r'kb_store', target='main', filter='D')
ns.formulas = os.path.join(ns.store, 'formulas')
ns.chunks = os.path.join(ns.store, 'staging', 'pdfchunks')
ns.out = os.path.join(ns.store, 'staging', 'pdfchunks_fixed_D')

rows = []
for d in DOCS:
    try:
        rows.append(A.apply_one(d, ns))
    except Exception as e:
        rows.append({'doc_id': d, 'error': f'{type(e).__name__}: {e}'})

out = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_apply_D.json')
with open(out, 'w', encoding='utf-8') as fh:
    json.dump({'rows': rows,
               'total_replaced': sum(r.get('replaced', 0) for r in rows),
               'total_chunks': sum(r.get('chunks', 0) for r in rows),
               'total_unique': sum(r.get('unique', 0) for r in rows)}, fh, ensure_ascii=False, indent=1)
print('WROTE ' + out)
