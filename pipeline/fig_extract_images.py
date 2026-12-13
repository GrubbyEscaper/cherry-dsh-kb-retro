#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
fig_extract_images.py — 从 PDF 里提取"本身就是图片格式"的嵌入图，而不是整页渲染裁剪

为什么要它：
  现在 figure 流水线是「渲染整页 + 按图注位置启发式裁剪」，实测会出现 prose_bleed 过大
  （247d 那篇 163 行正文被框进图里）。如果图本身是内嵌位图，直接按 xref 抽出来就是精确边界，
  根本不需要裁。

做法：
  1. 逐页 page.get_images(full=True) 拿 xref / 像素尺寸
  2. page.get_image_bbox() 拿它在页面上的显示矩形（用于和图注对齐）
  3. 过滤掉小图（图标、装饰、单色块）与接近整页的扫描底图
  4. 用 doc.extract_image(xref) 原样落盘（不做重采样）
  5. 统计每篇「位图覆盖 / 矢量图缺失」比例，决定是否需要回退到渲染裁剪

用法:
  python fig_extract_images.py <pdf> [--out G:\\kb_store] [--min-px 200] [--min-area 0.02]
输出 JSON：每页内嵌图数量、保留数、被过滤原因、落盘路径
"""
import sys, os, json, argparse, hashlib
import pymupdf as fitz

for s in (sys.stdout, sys.stderr):
    try: s.reconfigure(encoding='utf-8', errors='replace')
    except Exception: pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('pdf')
    ap.add_argument('--out', default=r'kb_store')
    ap.add_argument('--min-px', type=int, default=200, help='短边像素下限')
    ap.add_argument('--min-area', type=float, default=0.02, help='占页面面积下限')
    a = ap.parse_args()

    doc = fitz.open(a.pdf)
    base = os.path.splitext(os.path.basename(a.pdf))[0]
    doc_id = hashlib.sha256(base.encode()).hexdigest()[:16]
    outdir = os.path.join(a.out, 'staging', 'figures_img', doc_id)
    os.makedirs(outdir, exist_ok=True)

    stats = {'doc_id': doc_id, 'pdf': a.pdf, 'pages': len(doc),
             'raw_images': 0, 'kept': 0, 'dropped_small': 0, 'dropped_fullpage': 0,
             'dropped_dupe': 0, 'files': [], 'per_page': []}
    seen = set()

    for pno in range(len(doc)):
        page = doc[pno]
        page_area = abs(page.rect.width * page.rect.height) or 1.0
        row = {'page': pno + 1, 'found': 0, 'kept': 0}
        for img in page.get_images(full=True):
            xref = img[0]
            stats['raw_images'] += 1
            row['found'] += 1
            try:
                info = doc.extract_image(xref)
                if not info or not info.get('image'):
                    stats.setdefault('errors', []).append(f'p{pno+1} xref={xref} 无法解码')
                    continue
            except Exception as e:
                stats.setdefault('errors', []).append(f'p{pno+1} xref={xref} 解码异常: {e}')
                continue
            w, h = info.get('width', 0), info.get('height', 0)
            ext = info.get('ext', 'png')
            if min(w, h) < a.min_px:
                stats['dropped_small'] += 1
                continue
            try:
                bbox = page.get_image_bbox(img)
            except Exception:
                bbox = None
            area_ratio = 0.0
            if bbox:
                area_ratio = abs(bbox.width * bbox.height) / page_area
            if area_ratio > 0.85:
                stats['dropped_fullpage'] += 1     # 整页扫描底图，不是插图
                continue
            if area_ratio and area_ratio < a.min_area:
                stats['dropped_small'] += 1
                continue
            key = hashlib.sha256(info['image']).hexdigest()[:16]
            if key in seen:
                stats['dropped_dupe'] += 1          # 同一图在多页复用
                continue
            seen.add(key)
            path = os.path.join(outdir, f'p{pno+1:02d}_x{xref}_{key[:8]}.{ext}')
            with open(path, 'wb') as fh:
                fh.write(info['image'])
            stats['kept'] += 1
            row['kept'] += 1
            stats['files'].append({'page': pno + 1, 'xref': xref, 'px': f'{w}x{h}',
                                   'area_ratio': round(area_ratio, 3), 'ext': ext,
                                   'path': path, 'sha': key})
        stats['per_page'].append(row)

    print(json.dumps(stats, ensure_ascii=False))


if __name__ == '__main__':
    main()
