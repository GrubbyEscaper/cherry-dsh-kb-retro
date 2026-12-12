#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
fig_geom.py — 版面几何：图注定位 + 栏宽测量 + 图区（figure region）推导

单一职责：只回答两个问题
  1. 这页的图注在哪、图注有多宽（用来判分栏）
  2. 这张图在图注上方的哪块矩形里

被 fig_pipeline.py（裁图）和 formula_restore.py（剔除图内标注）共用，
避免两处各写一套边界判断、结论互相打架。

分栏判定（按图注宽度为主信号，墨迹为仲裁信号）：
  栏宽 col_w 由正文段落的中位宽度估计；图注宽 / col_w 即"图注占几栏"。
    >= 1.45 栏  → 通栏图（横跨两栏）
    <= 0.80 栏  → 单栏图，按图注中心取左右栏
    中间地带    → 看墨迹（drawings/images/短文字）是否真的跨过页面中线
"""
import re
import pymupdf as fitz

CAP_RE = re.compile(r'^\s*(?:FIG\.?|Figure|FIGURE)\s*(\d+)\s*[\.\|:]?', re.I)
CAP_CN = re.compile(r'^\s*图\s*(\d+)')

FULL_RATIO = 1.45      # 图注宽 >= 1.45 栏 → 通栏
ONE_RATIO = 1.25       # 图注宽 <= 1.25 栏 → 单栏（PRL 单栏图注本身就约等于 1 栏，1.00 是常态）


def prose_words(text):
    """英文实词数：区分正文段落 vs 公式/OCR 碎片"""
    return len(re.findall(r'[A-Za-z]{3,}', text))


def find_captions(page):
    """返回 [{n, text, rect}]，同号取最长（图注可能被拆成多个 block）"""
    out = []
    for b in page.get_text('blocks'):
        x0, y0, x1, y1, text = b[0], b[1], b[2], b[3], b[4]
        head = text.strip()[:60]
        m = CAP_RE.match(head) or CAP_CN.match(head)
        if not m:
            continue
        num = int(m.group(1))
        if num <= 0 or num > 40:
            continue
        full = re.sub(r'\s+', ' ', text.strip())
        if len(full) < 25:
            continue
        out.append({'n': num, 'text': full, 'rect': fitz.Rect(x0, y0, x1, y1)})
    best = {}
    for c in out:
        if c['n'] not in best or len(c['text']) > len(best[c['n']]['text']):
            best[c['n']] = c
    return sorted(best.values(), key=lambda c: c['n'])


def page_columns(page):
    """(mid, col_w, ncols)：页面中线、正栏宽中位数、排版栏数（1|2）

    图注块必须排除：它和正文同宽，掺进来会把 col_w 抬到"图注宽"，
    于是每张图都算出 ratio≈1.00，判决全部掉进边界区（2026-12-11 实测踩过）。
    """
    W = page.rect.width
    mid = W / 2.0
    spans = []
    for b in page.get_text('blocks'):
        text = b[4] or ''
        head = text.strip()[:40]
        if CAP_RE.match(head) or CAP_CN.match(head):
            continue
        if len(text.strip()) < 60 or prose_words(text) < 12:
            continue
        spans.append((b[0], b[2]))
    if not spans:
        return mid, W, 1
    narrow = [x1 - x0 for x0, x1 in spans if (x1 - x0) < 0.62 * W]
    pool = narrow or [x1 - x0 for x0, x1 in spans]
    pool.sort()
    col_w = pool[len(pool) // 2]
    left = sum(1 for x0, x1 in spans if x1 <= mid + 8)
    right = sum(1 for x0, x1 in spans if x0 >= mid - 8)
    # 左右两侧都有"窄段落"就是双栏。别要求各≥2：论文末页常只剩一两段，
    # 若因此判成单栏，通栏/单栏就全靠猜（2026-12-11 实测 p3 判错）。
    if left >= 1 and right >= 1 and narrow:
        ncols = 2
    elif left >= 2 and right >= 2:
        ncols = 2
    else:
        ncols = 1
    return mid, max(col_w, 60.0), ncols


_INK_CACHE = {}


def ink_boxes(page):
    """页面上所有「图形墨迹」的 bbox 列表（矢量路径 + 位图），带缓存。

    用 get_bboxlog() 而不是 get_drawings()：后者要构造 Drawing 对象，PRL 单页可达
    4 万+ 算子，逐图估算会把整篇跑成分钟级；bboxlog 只回 (类型, 矩形)，快一个数量级。
    """
    key = (id(page.parent), page.number)
    hit = _INK_CACHE.get(key)
    if hit is not None:
        return hit
    out = []
    page_area = max(page.rect.get_area(), 1.0)
    try:
        log = page.get_bboxlog()
    except Exception:
        log = []
    for item in log:
        try:
            typ, r = item[0], item[1]
        except Exception:
            continue
        if typ and 'text' in typ:
            continue
        rr = fitz.Rect(r)
        if rr.is_empty or rr.width < 4 or rr.height < 4:
            continue
        if rr.get_area() > 0.85 * page_area:      # 整页底图/扫描层：不是图的边界
            continue
        out.append(rr)
    if len(_INK_CACHE) > 4000:
        _INK_CACHE.clear()
    _INK_CACHE[key] = out
    return out


def _ink_span(page, y_top, y_bot, x_lo, x_hi):
    """[y_top, y_bot] 带内、x 落在 [x_lo, x_hi] 的墨迹并集矩形（没有则 None）"""
    band = fitz.Rect(x_lo, y_top, x_hi, y_bot)
    if band.is_empty:
        return None
    acc = None
    for r in ink_boxes(page):
        if not (r & band).is_empty:
            acc = r if acc is None else (acc | r)
    return acc


def page_top_margin(page):
    """页眉带的下沿：期刊页眉（含那条通栏细线）之下的 y。

    没有它，裁剪框会从 y=20 起，把 "PHYSICAL REVIEW LETTERS 124, 056802 (2020)"
    和横线一起框进图里（2026-12-11 在 056802 上实测到）。

    两条互相兜底：细线看矢量墨迹，页眉看文字内容——不少页面只有文字没有线。
    """
    H, W = page.rect.height, page.rect.width
    y = 0.0
    for r in ink_boxes(page):
        if r.y0 < 0.14 * H and r.width > 0.55 * W and r.height < 8:
            y = max(y, r.y1)
    for b in page.get_text('blocks'):
        txt = (b[4] or '').strip()
        # 只有"贴在最上沿"的块才可能是页眉：右栏顶部的公式块会长得也像短句，
        # 按 10%H 判会把图 1 的顶部一起裁掉（131.256602 的 F1 曾缩到 43pt）。
        if b[3] > 0.065 * H or not txt:
            continue
        if (re.search(r'PHYSICAL REVIEW|PRL\b|LETTERS|VOL\.|arXiv|©|\bISSN\b', txt)
                or (prose_words(txt) >= 3 and len(txt) >= 20)):
            y = max(y, b[3] + 3)
    return y


def figure_region(page, cap):
    """以图注为基准向上取图区；分栏由『图注宽 / 栏宽』决定。

    顺序很重要：先按图注定栏宽 → 再在该栏内找正文底边当上边界。
    反过来的话，另一栏的段落会把上边界拉高，正文就混进图里。

    结果写回 cap：
      cap['col_rule']  判定依据（可审计）
      cap['cap_ratio'] 图注宽 / 栏宽
    """
    W, H = page.rect.width, page.rect.height
    mid, col_w, ncols = page_columns(page)
    cr = cap['rect']
    ratio = cr.width / max(col_w, 1.0)
    cap['cap_ratio'] = round(ratio, 2)
    floor = page_top_margin(page)
    band_top = max(floor, cr.y0 - 700)

    # ---- 先定横向范围 ----
    if ncols == 1:
        x0, x1 = 0, W
        cap['col_rule'] = f'单栏排版(栏宽{col_w:.0f}pt) → 整页宽'
    elif ratio >= FULL_RATIO:
        x0, x1 = 0, W
        cap['col_rule'] = f'图注 {cr.width:.0f}pt = {ratio:.2f} 栏 ≥{FULL_RATIO} → 通栏'
    elif ratio <= ONE_RATIO:
        x0, x1 = (0, mid) if cr.x0 < mid else (mid, W)
        cap['col_rule'] = (f'图注 {cr.width:.0f}pt = {ratio:.2f} 栏 ≤{ONE_RATIO} → 单栏'
                           f'({"左" if cr.x0 < mid else "右"})')
    else:
        # 图注宽度落在边界区：看墨迹有没有真的跨过页面中线（并集宽度一次判完，
        # 左右两半各自求缝会被"整页底图"这类对象搞出负数溢出）
        ink = _ink_span(page, band_top, cr.y0 - 2, 0, W)
        if ink is not None and ink.width > 0.72 * W and ink.x0 < mid - 8 and ink.x1 > mid + 8:
            x0, x1 = 0, W
            cap['col_rule'] = (f'图注 {ratio:.2f} 栏(边界区) → 墨迹跨中线(宽{ink.width:.0f}pt) → 通栏')
        else:
            x0, x1 = (0, mid) if cr.x0 < mid else (mid, W)
            cap['col_rule'] = f'图注 {ratio:.2f} 栏(边界区) → 墨迹未跨中线 → 单栏'

    # ---- 再在 [x0,x1] 内找图的上边界 ----
    prose_top = floor
    for b in page.get_text('blocks'):
        bx0, by0, bx1, by1, text = b[0], b[1], b[2], b[3], b[4]
        if by1 > cr.y0 - 1 or by1 <= prose_top:
            continue
        ov = min(bx1, x1) - max(bx0, x0)
        if ov < 0.5 * max(bx1 - bx0, 1.0):        # 只算压在本图横向范围上的段落
            continue
        head = (text or '').strip()[:40]
        if CAP_RE.match(head) or CAP_CN.match(head):
            continue
        if prose_words(text) >= 6 and len(text.strip()) >= 40:
            prose_top = max(prose_top, by1)

    # 段落 bbox 的行距留白会盖住图顶：墨迹若起始在正文底边之上，就以墨迹顶为准，
    # 把被 bbox 吃掉的图顶补回来；墨迹在正文底边之下则说明中间是空的，维持正文底边。
    ink_top = None
    for r in ink_boxes(page):
        if r.x1 <= x0 or r.x0 >= x1 or r.y1 <= floor:
            continue
        if prose_top - 200 <= r.y0 <= prose_top + 40:
            ink_top = r.y0 if ink_top is None else min(ink_top, r.y0)
    top = prose_top
    if ink_top is not None and ink_top < prose_top - 4:
        top = max(floor, ink_top - 6)
    if top >= cr.y0 - 40:
        top = max(floor, cr.y0 - 320)

    rect = fitz.Rect(x0 + 4, top + 2, x1 - 4, cr.y0 - 3)
    if rect.height < 80 or rect.width < 80:
        # 太矮就退到"正文底边"为止，绝不往正文里退 320pt：
        # 裁短一点只丢图顶要素，吃进正文直接毁掉整个图块（086803 F1 曾因此带 112 词正文）。
        rect = fitz.Rect(x0 + 4, max(floor, prose_top) + 2, x1 - 4, cr.y0 - 3)
    return rect


def figures_on_page(page):
    """[{n, caption, rect, rect_cap, col_rule, cap_ratio}]

    rect     = 图注上方的图区（裁图用）
    rect_cap = 图注自身的矩形（图注里的参数式属于图，不是正文公式）
    """
    out = []
    for cap in find_captions(page):
        rect = figure_region(page, cap)
        cr = fitz.Rect(cap['rect'])
        out.append({'n': cap['n'], 'caption': cap['text'], 'rect': rect,
                    'rect_cap': fitz.Rect(cr.x0 - 2, cr.y0 - 2, cr.x1 + 2, cr.y1 + 2),
                    'col_rule': cap.get('col_rule', ''), 'cap_ratio': cap.get('cap_ratio')})
    return out
