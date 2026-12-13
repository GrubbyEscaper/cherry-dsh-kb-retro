#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""mk_redo.py — 生成需要重跑的图表文档清单 _redo_figs.json

判据：derived 里有图/正文但 figrun 最新报告 figures==0（说明图注没识别到），
或 derived 缺失。按完整基名输出，供 full_figures.py --only 使用。
"""
import glob, json, os, re

HERE = os.path.dirname(os.path.abspath(__file__))
STORE = r'kb_store'
PDF_DIR = r'$PAPER_LIB'
MD_DIR = r'src'


def idx(root, ext):
    m = {}
    for dirpath, _d, files in os.walk(root):
        for fn in files:
            if fn.lower().endswith(ext):
                m.setdefault(os.path.splitext(fn)[0], os.path.join(dirpath, fn))
    return m


def main():
    pdfs, mds = idx(PDF_DIR, '.pdf'), idx(MD_DIR, '.md')
    pairs = sorted(set(pdfs) & set(mds))

    # 最新 figrun 的 figures 数
    latest = {}
    for p in glob.glob(os.path.join(STORE, 'reports', 'figrun_*.json')):
        m = re.match(r'figrun_(\d+)(?:_([0-9a-f]{8}))?\.json$', os.path.basename(p))
        if not m:
            continue
        rid, suf = m.group(1), m.group(2) or ''
        try:
            o = json.load(open(p, encoding='utf-8'))
        except Exception:
            continue
        base = os.path.splitext(os.path.basename(o.get('pdf', '')))[0]
        k = suf or base
        if k not in latest or rid > latest[k][0]:
            latest[k] = (rid, o.get('figures', 0))

    redo = []
    for base in pairs:
        d = os.path.join(STORE, 'derived', base + '.figures.md')
        n_fig = None
        if os.path.exists(d):
            try:
                with open(d, encoding='utf-8') as fh:
                    n_fig = fh.read().count('## Figure ')
            except Exception:
                n_fig = None
        if n_fig is None or n_fig == 0:
            redo.append(base)

    json.dump(redo, open(os.path.join(HERE, '_redo_figs.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=1)
    print(len(redo))


if __name__ == '__main__':
    main()
