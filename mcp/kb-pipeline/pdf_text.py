#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
pdf_text.py — 从 PDF 按正确阅读顺序抽正文（双栏感知）

用途：替代 Cherry 导出的乱序 md —— 它把双栏 PDF 串成了表格，句子被切断在单元格里。

排序策略：
  1. 文本块按 x 位置分三组：左栏 / 右栏 / 通栏
  2. 逐栏按 y 排序；通栏块按其 y 位置插入（先放完它上方的两栏内容）
"""
import sys, os, re, json, argparse
import pymupdf as fitz


def order_blocks(page):
    W = page.rect.width
    mid = W / 2.0
    spans, left, right = [], [], []
    for b in page.get_text('blocks'):
        x0, y0, x1, y1, text = b[0], b[1], b[2], b[3], b[4]
        if not text.strip():
            continue
        if x1 <= mid + 6:
            left.append((y0, x0, text))
        elif x0 >= mid - 6:
            right.append((y0, x0, text))
        else:
            spans.append((y0, x0, text))
    left.sort(); right.sort(); spans.sort()

    out = []
    li = ri = 0
    for y0, x0, text in spans:
        while li < len(left) and left[li][0] < y0:
            out.append(left[li][2]); li += 1
        while ri < len(right) and right[ri][0] < y0:
            out.append(right[ri][2]); ri += 1
        out.append(text)
    while li < len(left):
        out.append(left[li][2]); li += 1
    while ri < len(right):
        out.append(right[ri][2]); ri += 1
    return out


def dehyphen(s):
    return re.sub(r'(\w)-\s*\n\s*(\w)', r'\1\2', s)


def merge_paragraphs(blocks):
    """把被版面折行切开的块合并回段落：上行不以句末标点结尾且下行小写起头 → 合并"""
    out = []
    for b in blocks:
        b = b.strip()
        if not b:
            continue
        if out:
            prev = out[-1]
            ends_soft = not re.search(r'[\.\!\?。！？:：;；]\s*$', prev)
            starts_lower = bool(re.match(r'^[a-z,;:\)\]\'"”’]', b))
            starts_punct = bool(re.match(r'^[,;:\)\]\.]', b))
            if ends_soft and (starts_lower or starts_punct):
                out[-1] = prev.rstrip() + ' ' + b
                continue
        out.append(b)
    return out


def stitch_pages(page_blocks):
    """跨页续句：上一页末块不以句末标点收尾、下一页首块小写/标点起头 → 合并"""
    out = []
    for blocks in page_blocks:
        for b in blocks:
            if out:
                prev = out[-1]
                ends_soft = not re.search(r'[\.\!\?。！？:：;；\|]\s*$', prev)
                starts_cont = bool(re.match(r'^[a-z,;:\)\]\'"”’]', b.strip()))
                if ends_soft and starts_cont:
                    out[-1] = prev.rstrip() + ' ' + b.strip()
                    continue
            out.append(b)
    return out


def extract(pdf, out_path=None):
    doc = fitz.open(pdf)
    page_blocks = [merge_paragraphs(order_blocks(doc[pno])) for pno in range(len(doc))]
    doc_blocks = stitch_pages(page_blocks)
    text = dehyphen('\n\n'.join(doc_blocks))
    text = re.sub(r'\n{3,}', '\n\n', text)
    if out_path:
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        open(out_path, 'w', encoding='utf-8').write(text)
    return text, len(doc)


def scramble_score(text):
    """乱序指标：以句末标点结尾的段落比例（越低越乱）"""
    paras = [p.strip() for p in re.split(r'\n\s*\n', text) if len(p.strip()) > 80]
    if not paras:
        return 0.0
    good = sum(1 for p in paras if re.search(r'[\.\!\?。！？]\s*$|\)\s*$|\|\s*$', p))
    return good / len(paras)


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('pdf')
    ap.add_argument('--out', default='')
    ap.add_argument('--show', type=int, default=0, help='打印前 N 行样本')
    a = ap.parse_args()
    for s in (sys.stdout, sys.stderr):
        try: s.reconfigure(encoding='utf-8', errors='replace')
        except Exception: pass
    text, pages = extract(a.pdf, a.out or None)
    print(json.dumps({'pdf': os.path.basename(a.pdf), 'pages': pages,
                      'chars': len(text), 'scramble_ok': round(scramble_score(text), 3),
                      'out': a.out or '(未写盘)'}, ensure_ascii=False))
    if a.show:
        print('\n--- 前 %d 行 ---' % a.show)
        for line in text.split('\n')[:a.show]:
            print('  |' + line[:110])
