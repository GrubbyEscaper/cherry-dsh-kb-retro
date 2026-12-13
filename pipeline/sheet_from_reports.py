#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""sheet_from_reports.py — 按报告里的 sha 拼一张 QA 对照图（每格标注来源/bleed/分栏规则）

用法: python sheet_from_reports.py <store> <out.png>
"""
import sys, os, json, glob, traceback
from PIL import Image, ImageDraw, ImageFont


def _hook(t, e, tb):
    """把异常写到文件：这个沙箱里脚本的 stdout/stderr 都看不全，只能靠落盘。"""
    p = os.path.join(os.path.dirname(os.path.abspath(__file__)), '_sheet_err.txt')
    with open(p, 'w', encoding='utf-8') as fh:
        fh.write(''.join(traceback.format_exception(t, e, tb)))


sys.excepthook = _hook

STORE = sys.argv[1] if len(sys.argv) > 1 else r'kb_store'
OUT = (sys.argv[2] if len(sys.argv) > 2 else
       r'$CHERRY_DATA\Data\Agents\system\2026-12-01\1550be71-f268-4e89-a3dd-8e5c6a81cf20\fig_sheet_new.png')
COLS = 4
TW, TH = 430, 330
ONLY = [s for s in (sys.argv[3].split(',') if len(sys.argv) > 3 else []) if s]

# 同一篇会有多份历史报告 -> 只取最新一份（文件名尾部是 doc_id 前 8 位）
latest = {}
for f in sorted(glob.glob(os.path.join(STORE, 'reports', '*.json'))):
    key = os.path.basename(f).rsplit('_', 1)[-1]
    prev = latest.get(key)
    if prev is None or os.path.getmtime(f) > os.path.getmtime(prev):
        latest[key] = f

rows = []
for f in latest.values():
    if ONLY and os.path.basename(f).rsplit('_', 1)[-1].replace('.json', '') not in ONLY:
        continue
    d = json.load(open(f, encoding='utf-8'))
    if 'detail' not in d or 'pdf' not in d:      # 报告目录里还混着别的报告，跳过
        continue
    leaf = os.path.basename(d['pdf'])[:34]
    for x in d['detail']:
        if 'sha' not in x or 'size' not in x:      # 旧报告的 detail 结构不同，跳过
            continue
        cand = glob.glob(os.path.join(STORE, 'staging', 'figures', x['sha'] + '*.png'))
        rows.append({'doc': leaf, 'n': x['n'], 'sha': x['sha'], 'src': x.get('source', '?'),
                     'bleed': x.get('prose_bleed', -1), 'labels': x.get('labels', 0),
                     'size': x['size'], 'rule': x.get('col_rule', ''),
                     'img': cand[0] if cand else None})

rows.sort(key=lambda r: (r['doc'], r['n']))
n = len(rows)
lines = (n + COLS - 1) // COLS
sheet = Image.new('RGB', (COLS * TW, max(lines, 1) * (TH + 46)), (255, 255, 255))
dr = ImageDraw.Draw(sheet)
try:
    font = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 13)
except Exception:
    font = ImageFont.load_default()

for i, r in enumerate(rows):
    cx, cy = (i % COLS) * TW, (i // COLS) * (TH + 46)
    if r['img'] and os.path.exists(r['img']):
        try:
            im = Image.open(r['img']).convert('RGB')
            im.thumbnail((TW - 12, TH))
            sheet.paste(im, (cx + (TW - im.width) // 2, cy + 6))
        except Exception:
            dr.text((cx + 8, cy + 8), 'LOAD FAIL', fill=(200, 0, 0), font=font)
    dr.rectangle([cx, cy, cx + TW - 1, cy + TH + 45], outline=(210, 210, 210))
    dr.text((cx + 6, cy + TH + 4), f"{r['doc'][:16]} F{r['n']} {r['size']}", fill=(0, 0, 0), font=font)
    bad = r['bleed'] >= 20
    dr.text((cx + 6, cy + TH + 22), f"{r['src']} bleed={r['bleed']} lab={r['labels']}",
            fill=(200, 0, 0) if bad else (0, 110, 0), font=font)

sheet.save(OUT)
log = os.path.join(os.path.dirname(OUT), '_sheet_log.txt')
with open(log, 'w', encoding='utf-8') as fh:
    fh.write(json.dumps({'out': OUT, 'tiles': n, 'size': sheet.size,
                         'reports': len(latest)}, ensure_ascii=False))
