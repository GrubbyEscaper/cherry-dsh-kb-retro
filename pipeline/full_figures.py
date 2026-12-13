#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""full_figures.py — 全量图表流水线驱动（脱离终端运行，逐篇落进度）

与 figure-curator MCP 的 pending() 判据一致：
  pdf(E:\\文献 递归) ∩ md(G:\\Literature 递归) 按基名配对；derived/<base>.figures.md
  不存在，或内容仍含「待 VLM」占位 → 视为待办。

用法：
  python full_figures.py --store G:\\kb_store --shard 0 --shards 1
进度：<workspace>/_prog_figures.jsonl，每篇一行；重启自动跳过已成功篇。
"""
import argparse, json, os, sys, time, traceback, hashlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


def index_dir(root, ext):
    m = {}
    for dirpath, _dirs, files in os.walk(root):
        for fn in files:
            if fn.lower().endswith(ext):
                b = os.path.splitext(fn)[0]
                m.setdefault(b, os.path.join(dirpath, fn))
    return m


def pending(store, pdf_dir, md_dir):
    pdfs = index_dir(pdf_dir, '.pdf')
    mds = index_dir(md_dir, '.md')
    out = []
    for base in sorted(set(pdfs) & set(mds)):
        derived = os.path.join(store, 'derived', base + '.figures.md')
        if os.path.exists(derived):
            try:
                with open(derived, encoding='utf-8') as fh:
                    if '待 VLM' not in fh.read():
                        continue
            except Exception:
                pass
        out.append((base, pdfs[base], mds[base]))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--store', default=r'kb_store')
    ap.add_argument('--pdf-dir', default=r'$PAPER_LIB')
    ap.add_argument('--md-dir', default=r'src')
    ap.add_argument('--model', default='qwen3-vl-plus')
    ap.add_argument('--prompt-ver', default='v3')
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--shard', type=int, default=0)
    ap.add_argument('--shards', type=int, default=1)
    ap.add_argument('--tag', default='')
    ap.add_argument('--only', default='', help='只跑这些基名（逗号分隔或 json 文件路径），忽略 pending 判定')
    ap.add_argument('--tighten', action='store_true')
    a = ap.parse_args()
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass

    prog = os.path.join(HERE, '_prog_figures%s.jsonl' % (('_' + a.tag) if a.tag else ''))
    done = set()
    # 跨所有批次标签合并已完成集合
    import glob as _glob
    for pf in _glob.glob(os.path.join(HERE, '_prog_figures*.jsonl')):
        with open(pf, encoding='utf-8') as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except Exception:
                    continue
                if r.get('ok'):
                    done.add(r['base'])
    todo = [p for p in pending(a.store, a.pdf_dir, a.md_dir) if p[0] not in done]
    if a.only:
        want = a.only
        if os.path.exists(want):
            want = ','.join(json.load(open(want, encoding='utf-8')))
        names = [s.strip() for s in want.split(',') if s.strip()]
        pdfs = index_dir(a.pdf_dir, '.pdf')
        mds = index_dir(a.md_dir, '.md')
        forced = []
        for b in names:
            if b in pdfs and b in mds:
                forced.append((b, pdfs[b], mds[b]))
        todo = forced
    if a.shards > 1:
        todo = [p for i, p in enumerate(todo) if i % a.shards == a.shard]
    if a.limit:
        todo = todo[:a.limit]

    import fig_pipeline as FP
    total = len(todo)
    ok = fail = 0
    figs = 0
    for i, (base, pdf, md) in enumerate(todo, 1):
        t0 = time.time()
        sys.argv = ['fig_pipeline.py', '--pdf', pdf, '--md', md, '--out', a.store,
                    '--model', a.model, '--prompt-ver', a.prompt_ver, '--vlm']
        if a.tighten:
            sys.argv.append('--tighten')
        rec = {'base': base, 'pdf': pdf, 'i': i, 'n': total, 't': time.time()}
        try:
            FP.main()
            rec['ok'] = True
        except SystemExit:
            rec['ok'] = True
        except Exception as e:
            rec['ok'] = False
            rec['err'] = '%s: %s' % (type(e).__name__, e)
            rec['tb'] = traceback.format_exc()[-800:]
        rec['secs'] = round(time.time() - t0, 1)
        d = os.path.join(a.store, 'derived', base + '.figures.md')
        if os.path.exists(d):
            rec['chars'] = os.path.getsize(d)
            try:
                with open(d, encoding='utf-8') as fh:
                    txt = fh.read()
                rec['figs'] = txt.count('## Figure ')
                # 有图但描述没补齐 ⇒ 这次不算成功，下一轮会重跑
                if rec['ok'] and '待 VLM' in txt:
                    rec['ok'] = False
                    rec['err'] = 'derived 仍有「待 VLM」占位'
            except Exception:
                pass
        if rec['ok']:
            ok += 1
            figs += rec.get('figs') or 0
        else:
            fail += 1
        with open(prog, 'a', encoding='utf-8') as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + '\n')
        print('[%d/%d] %s ok=%s %.1fs figs=%s' % (i, total, base[:48], rec['ok'],
                                                  rec['secs'], rec.get('figs')), flush=True)

    summary = {'stage': 'figures', 'todo': total, 'ok': ok, 'fail': fail,
               'figs': figs, 'at': time.strftime('%Y-%m-%dT%H:%M:%S')}
    with open(os.path.join(HERE, '_prog_figures_summary%s.json' % (('_' + a.tag) if a.tag else '')), 'w',
              encoding='utf-8') as fh:
        json.dump(summary, fh, ensure_ascii=False, indent=1)
    print(json.dumps(summary, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
