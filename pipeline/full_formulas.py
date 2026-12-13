#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""full_formulas.py — 全量公式恢复驱动（D 通道，脱离终端运行，逐篇落进度）

文档清单取 pdfnorm（main + sm）已归一化的 131 篇，按 doc_id 反查 scope_scan.csv
拿到 PDF 绝对路径；每篇调 formula_restore.main() 并带 --high-value，
只写 formulas/<id>.d.json（不覆盖权威全量 <id>.json）。

进度：<workspace>/_prog_formulas.jsonl
"""
import argparse, csv, json, os, sys, time, traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


def corpus(store, scan_csv):
    """doc_id -> (rel_path, stage)；只用 pdfnorm 里确已归一化的 doc_id。"""
    known = {}
    for stage in ('main', 'sm'):
        p = os.path.join(store, 'staging', 'pdfnorm', stage)
        if os.path.isdir(p):
            for name in os.listdir(p):
                if os.path.isfile(os.path.join(p, name, 'document.md')):
                    known[name] = stage
    paths = {}
    if os.path.exists(scan_csv):
        with open(scan_csv, encoding='utf-8-sig', newline='') as fh:
            for row in csv.DictReader(fh):
                paths[row['doc_id']] = row['rel_path']
    out = []
    for did, stage in known.items():
        rel = paths.get(did)
        if not rel:
            continue
        out.append((did, os.path.join(r'$PAPER_LIB', rel), stage))
    out.sort(key=lambda r: (r[2] != 'main', r[1]))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--store', default=r'kb_store')
    ap.add_argument('--scan', default=os.path.join(HERE, 'scope_scan.csv'))
    ap.add_argument('--model', default='qwen3-vl-plus')
    ap.add_argument('--shard', type=int, default=0)
    ap.add_argument('--shards', type=int, default=1)
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--tag', default='')
    a = ap.parse_args()
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass

    prog = os.path.join(HERE, '_prog_formulas%s.jsonl' % (('_' + a.tag) if a.tag else ''))
    done = set()
    # 跨所有批次标签合并已完成集合：换 tag 继续跑时不会重做前面批次的文档
    import glob as _glob
    for pf in _glob.glob(os.path.join(HERE, '_prog_formulas*.jsonl')):
        with open(pf, encoding='utf-8') as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except Exception:
                    continue
                if r.get('ok'):
                    done.add(r['doc_id'])
    todo = [c for c in corpus(a.store, a.scan) if c[0] not in done]
    _corp = corpus(a.store, a.scan)
    if a.shards > 1:
        todo = [c for i, c in enumerate(todo) if i % a.shards == a.shard]
    if a.limit:
        todo = todo[:a.limit]

    import formula_restore as FR
    total = len(todo)
    ok = fail = 0
    items = 0
    for i, (did, pdf, stage) in enumerate(todo, 1):
        t0 = time.time()
        sys.argv = ['formula_restore.py', pdf, '--out', a.store, '--model', a.model,
                    '--high-value', '--min-ops', '2', '--max-words', '8']
        rec = {'doc_id': did, 'pdf': pdf, 'stage': stage, 'i': i, 'n': total, 't': time.time()}
        try:
            FR.main()
            rec['ok'] = True
        except SystemExit:
            rec['ok'] = True
        except Exception as e:
            rec['ok'] = False
            rec['err'] = '%s: %s' % (type(e).__name__, e)
            rec['tb'] = traceback.format_exc()[-800:]
        rec['secs'] = round(time.time() - t0, 1)
        p = os.path.join(a.store, 'formulas', did + '.d.json')
        if os.path.exists(p):
            try:
                with open(p, encoding='utf-8') as fh:
                    rec['items'] = len(json.load(fh).get('items', []))
            except Exception:
                rec['ok'] = False
                rec['err'] = 'd.json 无法解析'
        else:
            rec['ok'] = False
            rec['err'] = rec.get('err') or 'd.json 未生成'
            rec['items'] = 0
        if rec['ok']:
            ok += 1
            items += rec.get('items') or 0
        else:
            fail += 1
        with open(prog, 'a', encoding='utf-8') as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + '\n')
        print('[%d/%d] %s ok=%s %.1fs items=%s' % (i, total, os.path.basename(pdf)[:44],
                                                   rec['ok'], rec['secs'], rec.get('items')), flush=True)

    summary = {'stage': 'formulas', 'todo': total, 'ok': ok, 'fail': fail, 'items': items,
               'corpus': len(_corp), 'already_done': len(done),
               'scan_exists': os.path.exists(a.scan), 'scan': a.scan,
               'at': time.strftime('%Y-%m-%dT%H:%M:%S')}
    with open(os.path.join(HERE, '_prog_formulas_summary%s.json' % (('_' + a.tag) if a.tag else '')), 'w',
              encoding='utf-8') as fh:
        json.dump(summary, fh, ensure_ascii=False, indent=1)
    print(json.dumps(summary, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
