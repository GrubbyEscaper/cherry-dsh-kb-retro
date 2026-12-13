#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""扫 E:\\文献 全部 PDF，按 doc_id=sha256(basename)[:16] 对照 pdfnorm 已归一化目录，
输出 scope_scan.csv + 控制台汇总，用于确认“全量”到底覆盖哪些文件。"""
import os, sys, json, hashlib

PDF_DIR = r'$PAPER_LIB'
STORE = r'kb_store'
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'scope_scan.csv')


def ids(sub):
    p = os.path.join(STORE, 'staging', 'pdfnorm', sub)
    if not os.path.isdir(p):
        return {}
    d = {}
    for name in os.listdir(p):
        f = os.path.join(p, name, 'document.md')
        if os.path.isfile(f):
            d[name] = os.path.getsize(f)
    return d


main = ids('main')
sm = ids('sm')
rows = []
for root, dirs, files in os.walk(PDF_DIR):
    for fn in files:
        if not fn.lower().endswith('.pdf'):
            continue
        full = os.path.join(root, fn)
        base = os.path.splitext(fn)[0]
        did = hashlib.sha256(base.encode()).hexdigest()[:16]
        rel = os.path.relpath(full, PDF_DIR)
        mark = 'main' if did in main else ('sm' if did in sm else '')
        try:
            size = os.path.getsize(full)
        except OSError:
            size = -1
        rows.append((did, rel, size, mark or 'MISS'))

rows.sort(key=lambda r: (r[3] != 'main', r[3] != 'sm', r[1]))
with open(OUT, 'w', encoding='utf-8-sig', newline='') as fh:
    fh.write('doc_id,rel_path,bytes,stage\n')
    for r in rows:
        fh.write('%s,"%s",%d,%s\n' % (r[0], r[1].replace('"', '""'), r[2], r[3]))

from collections import Counter
c = Counter(r[3] for r in rows)
miss = [r for r in rows if r[3] == 'MISS']
summary = {'pdfs': len(rows), 'by_stage': dict(c),
           'pdfnorm_main': len(main), 'pdfnorm_sm': len(sm),
           'csv': OUT,
           'miss_sample': [{'rel': r[1], 'mb': round(r[2] / 1048576, 2)} for r in miss[:30]]}
with open(os.path.join(os.path.dirname(OUT), 'scope_scan.json'), 'w', encoding='utf-8') as fh:
    json.dump(summary, fh, ensure_ascii=False, indent=1)
