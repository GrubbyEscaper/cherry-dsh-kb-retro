#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
formula_apply.py — 把恢复出来的 LaTeX 写回切块

做法：
  读 formulas/<doc_id>.json + staging/pdfchunks/<target>/<doc_id>.jsonl
  对每条有 latex 的公式，在块内容里空白不敏感地定位 raw 文本，
  替换为  $$latex$$（解释）  —— 图注/表格不动，只在正文块内替换。
  输出到 staging/pdfchunks_fixed/<target>/<doc_id>.jsonl
"""
import sys, os, re, json, argparse

for s in (sys.stdout, sys.stderr):
    try: s.reconfigure(encoding='utf-8', errors='replace')
    except Exception: pass


def ws_norm(s):
    return re.sub(r'\s+', ' ', s).strip()


def build_pattern(raw):
    """把 raw 变成空白不敏感的正则"""
    parts = [re.escape(p) for p in ws_norm(raw).split(' ')]
    return re.compile(r'\s*'.join(parts), re.I)


def apply_one(doc_id, args):
    suffix = '.d' if getattr(args, 'filter', 'full') == 'D' else ''
    fpath = os.path.join(args.formulas, doc_id + suffix + '.json')
    if not os.path.exists(fpath):
        return {'doc_id': doc_id, 'skipped': 'no formulas json'}
    data = json.load(open(fpath, encoding='utf-8'))
    items = [it for it in data.get('items', []) if (it.get('latex') or '').strip()]
    src = os.path.join(args.chunks, args.target, doc_id + '.jsonl')
    if not os.path.exists(src):
        return {'doc_id': doc_id, 'skipped': 'no chunks jsonl'}

    pats, seen, dup = [], set(), 0
    for it in items:
        raw = it.get('raw', '').strip()
        latex = it['latex'].strip()
        if len(raw) < 6 or len(latex) < 2:
            continue
        if latex in seen:
            dup += 1          # 同一公式被多行候选重复识别，只回填第一次
            continue
        seen.add(latex)
        rep = '$$' + latex + '$$'
        if it.get('explanation'):
            rep += '（' + it['explanation'].strip() + '）'
        pats.append((build_pattern(raw), rep, it))

    out_lines, replaced = [], 0
    for line in open(src, encoding='utf-8'):
        c = json.loads(line)
        content = c['content']
        n_before = len(content)
        for pat, rep, _ in pats:
            # 用函数替换：rep 里含 LaTeX 反斜杠（\quad、\langle…），
            # 直接当模板会抛 re.error: bad escape \q
            content, n = pat.subn(lambda m, r=rep: r, content, count=1)
            replaced += n
        c['content'] = content
        c['tokens'] = max(1, len(content) // 4)
        c['formulas_applied'] = (len(content) != n_before)
        out_lines.append(c)

    os.makedirs(os.path.join(args.out, args.target), exist_ok=True)
    dst = os.path.join(args.out, args.target, doc_id + '.jsonl')
    with open(dst, 'w', encoding='utf-8') as fh:
        for c in out_lines:
            fh.write(json.dumps(c, ensure_ascii=False) + '\n')
    return {'doc_id': doc_id, 'formulas': len(items), 'unique': len(pats), 'dup_skipped': dup,
            'replaced': replaced, 'chunks': len(out_lines), 'out': dst}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--doc-id', required=True)
    ap.add_argument('--store', default=r'kb_store')
    ap.add_argument('--target', default='main')
    ap.add_argument('--filter', default='full', choices=['full', 'D'],
                    help='full=用 formulas/<id>.json（全量抽取）；D=用 formulas/<id>.d.json（D 判据筛选后）')
    ap.add_argument('--report', default='',
                    help='把本次结果写成 JSON 报告（覆盖写）。用于回答「replaced 到底算了什么」这类复核问题')
    ap.add_argument('--report-append', default='',
                    help='把本次结果追加成 JSONL（批量跑时每篇一行，便于逐篇对账）')
    a = ap.parse_args()
    a.formulas = os.path.join(a.store, 'formulas')
    a.chunks = os.path.join(a.store, 'staging', 'pdfchunks')
    # D 子集单独出目录，避免覆盖全量回填结果（单一写者约定）
    outdir_name = 'pdfchunks_fixed_D' if getattr(a, 'filter', 'full') == 'D' else 'pdfchunks_fixed'
    a.out = os.path.join(a.store, 'staging', outdir_name)
    res = apply_one(a.doc_id, a)
    print(json.dumps(res, ensure_ascii=False))

    # 落盘报告：以前 replaced 只在 stdout 里，事后无法逐篇复核（2026-12-12 的教训）
    if a.report:
        rp = os.path.abspath(a.report)
        os.makedirs(os.path.dirname(rp) or '.', exist_ok=True)
        with open(rp, 'w', encoding='utf-8') as fh:
            json.dump(res, fh, ensure_ascii=False, indent=1)
    if a.report_append:
        rp = os.path.abspath(a.report_append)
        os.makedirs(os.path.dirname(rp) or '.', exist_ok=True)
        with open(rp, 'a', encoding='utf-8') as fh:
            fh.write(json.dumps(res, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
