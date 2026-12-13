#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""apply_all.py — 对全部 doc_id 批量回填 D 集公式，输出 staging/pdfchunks_fixed_D/main

写 _apply_summary.json：每篇替换数、跳过原因。
"""
import argparse, glob, json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


class A:
    pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--store', default=r'kb_store')
    ap.add_argument('--target', default='main')
    a = ap.parse_args()

    import formula_apply as FA
    args = A()
    args.store = a.store
    args.target = a.target
    args.filter = 'D'
    args.formulas = os.path.join(a.store, 'formulas')
    args.chunks = os.path.join(a.store, 'staging', 'pdfchunks')
    args.out = os.path.join(a.store, 'staging', 'pdfchunks_fixed_D')

    docs = sorted(os.path.basename(p)[:-7] for p in
                  glob.glob(os.path.join(a.store, 'formulas', '*.d.json')))
    rows = []
    repl = 0
    for did in docs:
        try:
            r = FA.apply_one(did, args)
        except Exception as e:
            r = {'doc_id': did, 'error': '%s: %s' % (type(e).__name__, e)}
        n = r.get('replaced') or r.get('n_replaced') or 0
        repl += n if isinstance(n, int) else 0
        rows.append(r)
    out = {'docs': len(docs), 'replaced_total': repl,
           'skipped': sum(1 for r in rows if r.get('skipped')),
           'errors': [r for r in rows if r.get('error')],
           'sample': rows[:5]}
    json.dump(out, open(os.path.join(HERE, '_apply_summary.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=1)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        import traceback
        open(os.path.join(HERE, '_apply_err.txt'), 'w', encoding='utf-8').write(traceback.format_exc())
