#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""audit.py — 按 doc 去重审计图表/公式产物，找异常项

输出 audit.json：
  figures.per_doc[]      每篇最新一次 figrun 的裁剪统计
  figures.bleed_outliers prose_bleed 最大的 15 篇（含具体图）
  figures.pending[]      有 PDF+md 但没有 derived 的篇
  figs_errors[]          figrun 里的 error/零图
  formulas.zero_docs[]   D 集为 0 的文档及其 stats（判断是否真没有公式）
"""
import glob, json, os, re, sys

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
    # --- 图表：每个 doc 只认最新一次 figrun（文件名带 doc_id 前 8 位） ---
    runs = {}
    for p in glob.glob(os.path.join(STORE, 'reports', 'figrun_*.json')):
        m = re.match(r'figrun_(\d+)(?:_([0-9a-f]{8}))?\.json$', os.path.basename(p))
        if not m:
            continue
        rid, suf = m.group(1), m.group(2) or ''
        try:
            with open(p, encoding='utf-8') as fh:
                o = json.load(fh)
        except Exception:
            continue
        base = os.path.splitext(os.path.basename(o.get('pdf', '')))[0]
        key = suf or base
        prev = runs.get(key)
        if not prev or rid > prev[0]:
            runs[key] = (rid, p, o, base)

    per_doc = []
    bleed_out = []
    errors = []
    for key, (rid, p, o, base) in runs.items():
        c = o.get('crop', {}) or {}
        v = o.get('vlm', {}) or {}
        n_fig = o.get('figures', 0)
        per_doc.append({'base': base[:60], 'run': rid, 'figures': n_fig,
                        'embedded': c.get('embedded', 0), 'render': c.get('render', 0),
                        'bleed': c.get('prose_bleed_total', 0),
                        'fully_bound': o.get('fully_bound', 0),
                        'captions': o.get('with_caption', 0),
                        'labels': o.get('fig_labels', 0),
                        'vlm_failed': v.get('failed', 0)})
        if c.get('prose_bleed_total', 0):
            bleed_out.append({'base': base[:60], 'bleed': c['prose_bleed_total'],
                              'figures': n_fig, 'run': rid})
        if o.get('error') or n_fig == 0:
            errors.append({'base': base[:60], 'figures': n_fig, 'error': (o.get('error') or '')[:120]})

    bleed_out.sort(key=lambda r: -r['bleed'])

    # --- 待办：PDF ∩ md 且无 derived ---
    pdfs, mds = idx(PDF_DIR, '.pdf'), idx(MD_DIR, '.md')
    pending = []
    for base in sorted(set(pdfs) & set(mds)):
        if not os.path.exists(os.path.join(STORE, 'derived', base + '.figures.md')):
            pending.append(base[:70])

    # --- 公式：D 集为 0 的文档 ---
    zero = []
    for p in glob.glob(os.path.join(STORE, 'formulas', '*.d.json')):
        did = os.path.basename(p)[:-7]
        try:
            with open(p, encoding='utf-8') as fh:
                o = json.load(fh)
        except Exception:
            continue
        if o.get('items'):
            continue
        full = os.path.join(STORE, 'formulas', did + '.json')
        fs = {}
        if os.path.exists(full):
            try:
                with open(full, encoding='utf-8') as fh:
                    fs = json.load(fh).get('stats', {})
            except Exception:
                pass
        zero.append({'doc_id': did, 'pdf': os.path.basename(o.get('pdf', ''))[:58],
                     'stats_D': o.get('stats', {}), 'stats_full': fs})

    rep = {
        'figures': {
            'docs_with_run': len(per_doc),
            'figures_total': sum(d['figures'] for d in per_doc),
            'embedded': sum(d['embedded'] for d in per_doc),
            'render': sum(d['render'] for d in per_doc),
            'bleed_total': sum(d['bleed'] for d in per_doc),
            'docs_with_bleed': len(bleed_out),
            'bleed_outliers': bleed_out[:15],
            'fully_bound': sum(d['fully_bound'] for d in per_doc),
            'captions': sum(d['captions'] for d in per_doc),
            'labels': sum(d['labels'] for d in per_doc),
            'vlm_failed': sum(d['vlm_failed'] for d in per_doc),
            'errors': errors,
            'pending_count': len(pending),
            'pending_sample': pending[:12],
        },
        'formulas': {'zero_items_docs': zero},
    }
    with open(os.path.join(HERE, 'audit.json'), 'w', encoding='utf-8') as fh:
        json.dump(rep, fh, ensure_ascii=False, indent=1)


if __name__ == '__main__':
    main()
