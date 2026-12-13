#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""stage_report.py — 汇总公式/图表两阶段的真实产物，输出 stage_report.json

只读 G:\\kb_store，只写工作区，不需要提权。
"""
import glob, json, os, re, sys

HERE = os.path.dirname(os.path.abspath(__file__))
STORE = r'kb_store'
OUT = os.path.join(HERE, 'stage_report.json')


def prog_rows():
    rows = []
    for pf in glob.glob(os.path.join(HERE, '_prog_*.jsonl')):
        with open(pf, encoding='utf-8') as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except Exception:
                    continue
                r['_file'] = os.path.basename(pf)
                rows.append(r)
    return rows


def main():
    rows = prog_rows()
    new_docs = set(r['doc_id'] for r in rows if r.get('ok') and 'doc_id' in r)
    fig_docs_ok = set(r['base'] for r in rows if r.get('ok') and 'base' in r)
    fig_fail = [r for r in rows if r.get('base') and not r.get('ok')]

    # 公式产物
    djson = sorted(glob.glob(os.path.join(STORE, 'formulas', '*.d.json')))
    fulljson = [p for p in glob.glob(os.path.join(STORE, 'formulas', '*.json'))
                if not p.endswith('.d.json')]
    items_total = 0
    per_doc = {}
    empty = []
    for p in djson:
        did = os.path.basename(p)[:-7]
        try:
            with open(p, encoding='utf-8') as fh:
                o = json.load(fh)
        except Exception:
            empty.append(did)
            continue
        n = len(o.get('items', []))
        per_doc[did] = n
        items_total += n
        if n == 0:
            empty.append(did)

    # 归一化文档清单，找出没有 .d.json 的
    norm = {}
    for stage in ('main', 'sm'):
        d = os.path.join(STORE, 'staging', 'pdfnorm', stage)
        if os.path.isdir(d):
            for name in os.listdir(d):
                if os.path.isfile(os.path.join(d, name, 'document.md')):
                    norm[name] = stage
    have = set(os.path.basename(p)[:-7] for p in djson)
    missing = {k: v for k, v in norm.items() if k not in have}

    # 图表产物
    derived = glob.glob(os.path.join(STORE, 'derived', '*.figures.md'))
    fig_total = 0
    placeholder = []
    for p in derived:
        try:
            with open(p, encoding='utf-8') as fh:
                t = fh.read()
        except Exception:
            continue
        fig_total += t.count('## Figure ')
        if '待 VLM' in t:
            placeholder.append(os.path.basename(p)[:-12])

    # 图表运行报告：裁剪方式与越界
    crop = {'embedded': 0, 'render': 0, 'prose_bleed_total': 0, 'vlm_failed': 0,
            'vlm_calls': 0, 'vlm_seconds': 0.0, 'runs': 0, 'docs': 0,
            'header_in_crop': 0, 'tighten': 0}
    shots = []
    for p in glob.glob(os.path.join(STORE, 'reports', 'figrun_*.json')):
        try:
            with open(p, encoding='utf-8') as fh:
                o = json.load(fh)
        except Exception:
            continue
        crop['runs'] += 1
        crop['docs'] += 1
        c = o.get('crop', {}) or {}
        crop['embedded'] += c.get('embedded', 0)
        crop['render'] += c.get('render', 0)
        crop['prose_bleed_total'] += c.get('prose_bleed_total', 0)
        v = o.get('vlm', {}) or {}
        crop['vlm_calls'] += v.get('calls', 0)
        crop['vlm_failed'] += v.get('failed', 0)
        crop['vlm_seconds'] += v.get('seconds', 0) or 0
        for d in (o.get('detail') or []):
            if d.get('source') == 'embedded':
                crop['tighten'] += 1 if d.get('chip') == 'tighten' else 0

    rep = {
        'at': __import__('time').strftime('%Y-%m-%dT%H:%M:%S'),
        'formulas': {
            'docs_with_djson': len(djson),
            'normalized_docs': len(norm),
            'items_total': items_total,
            'empty_docs': empty,
            'missing_docs': missing,
            'per_doc_avg': round(items_total / len(djson), 1) if djson else 0,
            'per_doc_max': max(per_doc.values()) if per_doc else 0,
            'per_doc_max_id': max(per_doc, key=per_doc.get) if per_doc else '',
            'full_json_files': len(fulljson),
            'progress_ok': len(new_docs),
        },
        'figures': {
            'derived_md': len(derived),
            'figures_total': fig_total,
            'placeholder_docs': placeholder,
            'progress_ok_docs': len(fig_docs_ok),
            'progress_fail': [{'base': r['base'], 'err': r.get('err', '')[:160]} for r in fig_fail],
            'crop': crop,
        },
    }
    with open(OUT, 'w', encoding='utf-8') as fh:
        json.dump(rep, fh, ensure_ascii=False, indent=1)


if __name__ == '__main__':
    main()
