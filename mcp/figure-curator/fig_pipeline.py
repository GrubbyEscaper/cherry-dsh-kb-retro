#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
fig_pipeline.py — Agent 方案的图文结构化流水线（单篇可跑通）

  1) PyMuPDF 定位图注块（FIG. n / Figure n），推断图形区域（含矢量图）
  2) 200dpi 渲染裁剪成 PNG，算 sha256 做缓存键
  3) 从正文 md 里找「引用该图的句子」
  4) 可选：调 VLM（OpenAI 兼容端点）按自定义 prompt + JSON schema 出描述
  5) 组装 figure 块 → 派生 md；写报告

用法:
  python fig_pipeline.py --pdf X.pdf --md X.md --out D:\kb_store [--vlm] [--model qwen3-vl-plus] [--dpi 200]
"""
import argparse, hashlib, json, os, re, sys, time, base64, urllib.request

try:
    import pymupdf as fitz  # PyMuPDF >= 1.24 推荐写法
except ImportError:
    import fitz

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
# 版面几何统一由 fig_geom 提供：图注定位、栏宽测量、图区推导。
# formula_restore 用的是同一份，保证"图区"在两边是同一个矩形。
from fig_geom import find_captions, figure_region, prose_words as _prose_words, ink_boxes

PROMPT = """你是科研文献的图表解析专家。这是一篇拓扑声子晶体/声学拓扑文献中的一张插图。
请只依据图像本身作答，不要臆测。严格输出 JSON，字段如下：
{
  "figure_type": "示意图|能带图|相图|实验装置照片|显微/加工图|频谱/透射谱|场分布|表格图|其他",
  "description": "3-6 句客观描述：画的是什么、坐标轴含义、有几个子图各自展示什么",
  "trend": "若有定量趋势或结论（例如带隙打开、线性色散、频率范围），一句话写明；没有就填空字符串",
  "data_points": ["读到明确数值时列出，如 'gap 8.9-9.6 kHz'，没有就给空数组"],
  "axes": ["图中出现的轴名/单位"],
  "panels": "子图数量与标号，如 '(a)(b)(c)(d)'"
}"""


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def load_md(path):
    if not path or not os.path.exists(path):
        return ''
    with open(path, 'r', encoding='utf-8', errors='replace') as f:
        return f.read()


def load_labels(store, doc_id):
    """图内标注（由 formula_restore 剔除时落盘）：{图号: [标注文本]}"""
    p = os.path.join(store, 'staging', 'figlabels', doc_id + '.json')
    if not os.path.exists(p):
        return {}
    try:
        with open(p, encoding='utf-8') as fh:
            d = json.load(fh)
        return {int(k): (v.get('labels') or []) for k, v in (d.get('figures') or {}).items()}
    except Exception:
        return {}


def find_captions_legacy(page):
    """（已迁移到 fig_geom.find_captions，保留名字仅为兼容旧调用）"""
    return find_captions(page)


def _prose_words_legacy(text):
    return _prose_words(text)


def prose_bleed(page, rect):
    """裁剪区里混进了多少正文实词（量化裁切干净程度的指标）

    只算「纵向大半截都在框里」的段落：行距留白让 bbox 压线不算混入，
    否则指标会把图顶那一行文字的框高当成正文串进来（实测偏高约 26 词）。
    """
    n = 0
    for b in page.get_text('blocks'):
        r = fitz.Rect(b[0], b[1], b[2], b[3])
        inter = r & rect
        if inter.is_empty or inter.get_area() <= 0:
            continue
        if inter.height < 0.6 * r.height:
            continue
        if inter.get_area() / max(r.get_area(), 1) > 0.35:
            n += _prose_words(b[4])
    return n


def ink_bbox(page, cap, crop):
    """把裁切范围内的矢量绘图 + 位图并起来，得到『真正的墨迹边界』"""
    acc = None
    n = 0
    try:
        for d in page.get_drawings():
            r = fitz.Rect(d['rect'])
            if r.is_empty:
                continue
            if r.y1 <= cap['rect'].y0 and r.y0 >= cap['rect'].y0 - 460 and not (r & crop).is_empty:
                acc = r if acc is None else (acc | r)
                n += 1
    except Exception:
        return None, 0
    try:
        for info in page.get_image_info():
            r = fitz.Rect(info['bbox'])
            if r.is_empty:
                continue
            if r.y1 <= cap['rect'].y0 and r.y0 >= cap['rect'].y0 - 460 and not (r & crop).is_empty:
                acc = r if acc is None else (acc | r)
                n += 1
    except Exception:
        pass
    # 关键补充：坐标轴标签、(a) 这类短文字不是 drawing，必须并进来，
    # 否则收紧会把刻度和面板标号裁掉，VLM 就认不出子图。
    try:
        for b in page.get_text('blocks'):
            r = fitz.Rect(b[0], b[1], b[2], b[3])
            if r.is_empty or r.y1 > cap['rect'].y0 + 1:
                continue
            inter = r & crop
            if inter.is_empty or inter.get_area() / max(r.get_area(), 1.0) < 0.5:
                continue
            txt = b[4].strip()
            if not txt or len(txt) > 140:
                continue
            if _prose_words(txt) >= 8:      # 长句是正文，不能收
                continue
            acc = r if acc is None else (acc | r)
            n += 1
    except Exception:
        pass
    return acc, n


def refine_region(page, cap, crop):
    """受控收紧：只有满足全部保护条件才用墨迹框，否则原样返回启发式裁剪。

    保护条件（任意一条不过就放弃）：
      1. 绘图算子数 <= MAX_DRAWINGS（PRL 有 41 万个，聚合成整页会灾难性变差）
      2. 聚合到的墨迹对象 >= MIN_OBJECTS
      3. 墨迹框不越出裁剪区（容差 6pt）
      4. 面积比 0.45 ~ 1.15（不许缩太狠，防丢面板）
      5. 宽/高比例 >= 0.60 / 0.50
      6. 正文混入不增加
    """
    MAX_DRAWINGS = 20000
    MIN_OBJECTS = 3
    try:
        ndraw = len(page.get_drawings())
    except Exception:
        return crop, 'heuristic', {'reason': 'get_drawings 失败'}
    if ndraw > MAX_DRAWINGS:
        return crop, 'heuristic', {'reason': f'绘图算子系统过多({ndraw})', 'ndraw': ndraw}

    ink, nobj = ink_bbox(page, cap, crop)
    if ink is None or ink.is_empty or nobj < MIN_OBJECTS:
        return crop, 'heuristic', {'reason': '墨迹对象不足', 'nobj': nobj, 'ndraw': ndraw}

    tol = 6.0
    if (ink.x0 < crop.x0 - tol or ink.x1 > crop.x1 + tol
            or ink.y0 < crop.y0 - tol or ink.y1 > crop.y1 + tol):
        return crop, 'heuristic', {'reason': '墨迹框越界', 'ndraw': ndraw}

    ca = max(crop.get_area(), 1.0)
    ratio = ink.get_area() / ca
    if not (0.45 <= ratio <= 1.15):
        return crop, 'heuristic', {'reason': f'面积比异常({ratio:.2f})', 'ndraw': ndraw}

    if ink.width / max(crop.width, 1.0) < 0.60 or ink.height / max(crop.height, 1.0) < 0.50:
        return crop, 'heuristic', {'reason': '缩得过狠，可能丢面板', 'ndraw': ndraw}

    if ink.height < 50 or ink.width < 50:
        return crop, 'heuristic', {'reason': '墨迹框过小', 'ndraw': ndraw}

    before = prose_bleed(page, crop)
    after = prose_bleed(page, ink)
    if after > before:
        return crop, 'heuristic', {'reason': f'正文混入变差({before}->{after})', 'ndraw': ndraw}

    return ink, 'ink', {'ndraw': ndraw, 'nobj': nobj, 'ratio': round(ratio, 2),
                        'bleed_before': before, 'bleed_after': after}


def embed_covers(page, parts, rect0, max_uncovered=0.25):
    """内嵌位图是否"说得全"这张图：图区里的墨迹有多少没被位图覆盖。

    不少 PRL 图是「若干位图面板 + 若干矢量面板」拼起来的（119.195502 的 Fig. 1 就是），
    只看"有没有位图"会把整张图换成其中一个面板——比渲染差分得多。
    """
    if not parts:
        return False, 1.0
    total = covered = 0.0
    for r in ink_boxes(page):
        inter = r & rect0
        if inter.is_empty or inter.get_area() <= 0:
            continue
        a = inter.get_area()
        total += a
        best = 0.0
        for p in parts:
            ov = inter & p['bbox']
            if not ov.is_empty:
                best = max(best, ov.get_area())
        covered += min(a, best)
    if total <= 0:
        return False, 1.0
    uncovered = 1.0 - covered / total
    return uncovered <= max_uncovered, round(uncovered, 3)


def embedded_parts(doc, page, cap, rect0, min_px=150, min_area=0.02):
    """图区里的内嵌位图（图片格式的原图），按原位拼回去就不用裁了。

    判据只看「整幅都在图注上方」+「与图区横向重叠过半」，不依赖 rect0 的右边界：
    rect0 万一按单栏算窄了，位图自己会把通栏的宽度暴露出来。
    """
    page_area = max(page.rect.get_area(), 1.0)
    seen = set()
    parts = []
    for info in page.get_image_info(xrefs=True):
        bbox = fitz.Rect(info['bbox'])
        if bbox.is_empty or bbox.y1 > cap['rect'].y0 + 2:
            continue
        if bbox.get_area() / page_area < min_area:
            continue
        inter = bbox & rect0
        if inter.is_empty or inter.width < 0.5 * bbox.width:
            continue
        xref = info.get('xref', 0)
        if not xref:
            continue
        key = (xref, round(bbox.x0), round(bbox.y0), round(bbox.x1), round(bbox.y1))
        if key in seen:
            continue
        seen.add(key)
        try:
            im = doc.extract_image(xref)
        except Exception:
            continue
        if not im or not im.get('image'):
            continue
        if min(im.get('width', 0), im.get('height', 0)) < min_px:
            continue
        parts.append({'bbox': bbox, 'bytes': im['image'], 'px': (im['width'], im['height']),
                      'xref': xref})
    parts.sort(key=lambda p: (round(p['bbox'].y0 / 12), p['bbox'].x0))
    return parts


def compose_parts(parts, path, dpi=200, max_w=1400):
    """把内嵌位图按原页坐标拼成一张图（白纸合成，PIL 无关）。

    不缩放、不重采样：每张按它在页面上的 pt 尺寸插回去，再整页渲染。
    这样既拿到原图像素，又保留子图之间的相对位置。
    """
    x0 = min(p['bbox'].x0 for p in parts)
    y0 = min(p['bbox'].y0 for p in parts)
    x1 = max(p['bbox'].x1 for p in parts)
    y1 = max(p['bbox'].y1 for p in parts)
    W, H = max(x1 - x0, 1.0), max(y1 - y0, 1.0)
    tmp = fitz.open()
    pg = tmp.new_page(width=W, height=H)
    for p in parts:
        r = p['bbox']
        pg.insert_image(fitz.Rect(r.x0 - x0, r.y0 - y0, r.x1 - x0, r.y1 - y0),
                        stream=p['bytes'])
    pix = pg.get_pixmap(dpi=dpi)
    if max_w and pix.width > max_w:
        pix = pg.get_pixmap(dpi=max(72, int(dpi * max_w / pix.width)))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    pix.save(path)
    tmp.close()
    return pix.width, pix.height, (round(W, 1), round(H, 1))


ABBREV = ['Fig.', 'FIG.', 'Figs.', 'FIGS.', 'Figure', 'Eq.', 'Eqs.', 'Ref.', 'Refs.',
          'et al.', 'i.e.', 'e.g.', 'cf.', 'Sec.', 'Sect.', 'Suppl.', 'Phys.', 'Rev.',
          'Lett.', 'Nature', 'no.', 'No.', 'vs.', 'approx.']
_SENT = re.compile(r'(?<=[\.\!\?。！？])\s+')


def _protect(s):
    for i, a in enumerate(ABBREV):
        s = s.replace(a, a.replace('.', '\u2063'))  # 用不可见分隔符吃掉句点
    return s


def _restore(s):
    return s.replace('\u2063', '.')


def _garbled(t):
    """正文引用句里混进来的公式碎片/表格乱码：留着只会污染图块

    判据：竖线成串（表格被拍平）、数学符号占比过高（公式被 OCR 成一行）。
    """
    if t.count('|') >= 3:
        return True
    math = len(re.findall(r'[=∑∫∏√±∂∇<>≈≠≤≥⋅∼→←]', t))
    return math / max(len(t), 1) > 0.08


def find_refs(md, n):
    """找『引用第 n 张图』的句子。注意 Fig. 的句点不是句子边界。"""
    pats = [re.compile(r'(?:FIG\.?|Figure|FIGURE)\s*%d\b' % n, re.I), re.compile(r'图\s*%d\b' % n)]
    protected = _protect(md)
    sents = [_restore(x) for x in _SENT.split(protected)]
    hits = []
    for s in sents:
        t = re.sub(r'\s+', ' ', s).strip()
        if not (30 < len(t) < 900):
            continue
        if _garbled(t):
            continue
        if any(p.search(t) for p in pats) and not CAP_RE_cap(t):
            hits.append(t)
    # 去重后按长度排序：短的引用句信息密度更高，排前面
    uniq = list(dict.fromkeys(hits))
    uniq.sort(key=len)
    return uniq[:4]


def CAP_RE_cap(t):
    """该句是否本身就是图注开头（图注不算"正文引用"）"""
    return bool(re.match(r'^\s*(?:FIG\.?|Figure|FIGURE)\s*\d+\s*[\.\|:]', t, re.I)
                or re.match(r'^\s*图\s*\d+', t))


def call_vlm(img_path, model, api_key, base_url, caption='', timeout=90):
    with open(img_path, 'rb') as f:
        b64 = base64.b64encode(f.read()).decode()
    ask = PROMPT
    if caption:
        ask += ("\n\n这张图的原文图注是：\n" + caption[:1800] +
                "\n\n要求：描述中的子图标号必须与图注一致。"
                "只有当你确实看不到图注提到的某些子图时，才在 description 末尾追加"
                "『注意：缺少子图 <编号>』；所有子图都能看到时，不要加任何此类提示。")
    payload = {
        "model": model,
        "messages": [{
            "role": "user",
            "content": [
                {"type": "image_url", "image_url": {"url": "data:image/png;base64," + b64}},
                {"type": "text", "text": ask}
            ]
        }],
        "temperature": 0.1
    }
    req = urllib.request.Request(
        base_url.rstrip('/') + '/chat/completions',
        data=json.dumps(payload).encode(),
        headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + api_key}
    )
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = json.loads(r.read().decode())
    txt = body['choices'][0]['message']['content']
    usage = body.get('usage', {})
    m = re.search(r'\{[\s\S]*\}', txt)
    data = json.loads(m.group(0)) if m else {"raw": txt}
    return data, usage, round(time.time() - t0, 1)


def main():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument('--pdf', required=True)
    ap.add_argument('--md', default='')
    ap.add_argument('--out', default=r'kb_store')
    ap.add_argument('--vlm', action='store_true')
    ap.add_argument('--model', default='qwen3-vl-plus')
    ap.add_argument('--prompt-ver', default='v1')
    ap.add_argument('--dpi', type=int, default=200)
    ap.add_argument('--emit-chunks', default='', help='输出图块 jsonl 目录（与正文切块同格式，可直接上传）')
    ap.add_argument('--no-embed', action='store_true',
                    help='对照用：不复用内嵌位图，一律整页渲染裁剪')
    ap.add_argument('--tighten', action='store_true',
                    help='受控收紧（默认关）。实测收益与标签完整性冲突：开=正文混入 1/6/6 但面板标号可能被裁；关=保持原裁剪')
    args = ap.parse_args()
    tighten = args.tighten or os.environ.get('FIG_TIGHTEN') == '1'

    out = args.out
    figdir = os.path.join(out, 'staging', 'figures')      # DESIGN §1：图片资源
    cache = os.path.join(out, 'cache', 'vlm')            # DESIGN §1：cache/vlm/<sha>_<model>_<pv>.json
    derived = os.path.join(out, 'derived')
    reports = os.path.join(out, 'reports')
    for d in (figdir, cache, derived, reports):
        os.makedirs(d, exist_ok=True)

    api_key = os.environ.get('DASHSCOPE_API_KEY', '')
    base_url = os.environ.get('DASHSCOPE_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1')

    doc = fitz.open(args.pdf)
    base = os.path.splitext(os.path.basename(args.pdf))[0]
    doc_id = hashlib.sha256(base.encode()).hexdigest()[:16]
    md = load_md(args.md)
    labels = load_labels(out, doc_id)
    figures = []

    for pno in range(len(doc)):
        page = doc[pno]
        for cap in find_captions(page):
            rect0 = figure_region(page, cap)
            col_rule = cap.get('col_rule', '')
            tmp = os.path.join(figdir, '_tmp.png')
            uncov = None
            parts = [] if args.no_embed else embedded_parts(doc, page, cap, rect0)
            if parts:
                ok, uncov = embed_covers(page, parts, rect0)
                if not ok:
                    parts = []          # 位图只覆盖了一部分，图里还有矢量面板 → 退回渲染
            if parts:
                # 内嵌位图优先：原图像素 + 原位拼接，不存在裁到正文的可能
                w, h, box = compose_parts(parts, tmp, dpi=args.dpi)
                rect = None
                crop_mode = 'embedded'
                bleed = 0
                meta = {'parts': len(parts), 'box': box, 'col_rule': col_rule,
                        'xrefs': [p['xref'] for p in parts][:6]}
            else:
                if tighten:
                    rect, crop_mode, meta = refine_region(page, cap, rect0)
                else:
                    rect, crop_mode, meta = rect0, 'heuristic', {'reason': 'tighten 未启用（默认）'}
                if uncov is not None:
                    meta['embed_uncovered'] = uncov      # 位图覆盖不足、退回渲染的比例
                meta['col_rule'] = col_rule
                meta['cap_ratio'] = cap.get('cap_ratio')
                pix = page.get_pixmap(clip=rect, dpi=args.dpi)
                pix.save(tmp)
                w, h = pix.width, pix.height
                bleed = prose_bleed(page, rect)
            sha = sha256(tmp)
            fpath = os.path.join(figdir, sha[:16] + '.png')
            os.replace(tmp, fpath)
            cache_key = f'{sha}_{args.model}_{args.prompt_ver}'
            figures.append({
                'page': pno + 1, 'n': cap['n'], 'caption': cap['text'],
                'rect': [round(v, 1) for v in rect] if rect is not None else None,
                'w': w, 'h': h,
                'file': fpath, 'sha': sha, 'cache_key': cache_key,
                'source': 'embedded' if parts else 'render',
                'crop_mode': crop_mode, 'crop_meta': meta,
                'col_rule': col_rule,
                'prose_bleed': bleed,
                'fig_labels': labels.get(cap['n'], []),
                'text_refs': find_refs(md, cap['n'])
            })

    # VLM 阶段（命中缓存不重复付费）
    vlm_stats = {'calls': 0, 'cached': 0, 'failed': 0, 'seconds': 0.0, 'prompt_tokens': 0, 'completion_tokens': 0}
    if args.vlm:
        if not api_key:
            print('!! 未提供 DASHSCOPE_API_KEY，跳过 VLM', file=sys.stderr)
        else:
            for f in figures:
                cp = os.path.join(cache, f['cache_key'] + '.json')
                if os.path.exists(cp):
                    vlm_stats['cached'] += 1
                    with open(cp, encoding='utf-8') as fh:
                        f['vlm'] = json.load(fh)
                    continue
                try:
                    data, usage, secs = call_vlm(f['file'], args.model, api_key, base_url, f.get('caption') or '')
                    with open(cp, 'w', encoding='utf-8') as fh:
                        json.dump(data, fh, ensure_ascii=False, indent=2)
                    f['vlm'] = data
                    vlm_stats['calls'] += 1
                    vlm_stats['seconds'] += secs
                    vlm_stats['prompt_tokens'] += usage.get('prompt_tokens', 0)
                    vlm_stats['completion_tokens'] += usage.get('completion_tokens', 0)
                    print(f'  VLM ok Fig.{f["n"]} ({secs}s)', file=sys.stderr)
                except Exception as e:
                    vlm_stats['failed'] += 1
                    f['vlm_error'] = str(e)[:300]
                    print(f'  VLM FAIL Fig.{f["n"]}: {e}', file=sys.stderr)

    # 组装 figure 块
    blocks = []
    for f in sorted(figures, key=lambda x: (x['page'], x['n'])):
        L = [f'<!-- FIGURE p{f["page"]} n{f["n"]} sha={f["sha"][:12]} {f["w"]}x{f["h"]} src={f["source"]} -->',
             f'## Figure {f["n"]}（第 {f["page"]} 页）',
             f'**图注（原文）**：{f["caption"]}']
        if f.get('fig_labels'):
            L.append('**图内标注（文本层）**：' + '、'.join(f['fig_labels']))
        if f['text_refs']:
            L.append('**正文引用**：')
            L += [f'- {r}' for r in f['text_refs']]
        else:
            L.append('**正文引用**：（未找到显式引用句）')
        v = f.get('vlm')
        if v:
            if v.get('figure_type'):
                L.append(f'**图类型**：{v["figure_type"]}')
            if v.get('description'):
                L.append(f'**图像内容**：{v["description"]}')
            if v.get('trend'):
                L.append(f'**趋势/结论**：{v["trend"]}')
            if v.get('data_points'):
                L.append('**关键数据**：' + '；'.join(map(str, v['data_points'])))
            if v.get('axes'):
                L.append('**坐标轴**：' + '；'.join(map(str, v['axes'])))
        elif f.get('vlm_error'):
            L.append(f'**图像内容**：（VLM 失败：{f["vlm_error"][:120]}）')
        else:
            L.append('**图像内容**：（待 VLM，缓存键 ' + f['cache_key'][:24] + '…）')
        L.append(f'**图片文件**：{f["file"]}')
        blocks.append('\n'.join(L))

    out_md = os.path.join(derived, base + '.figures.md')
    with open(out_md, 'w', encoding='utf-8') as fh:
        fh.write(f'# {base} — 图表结构化附录\n\n')
        fh.write(f'> 源 PDF：{args.pdf}\n> 生成：{time.strftime("%Y-%m-%d %H:%M:%S")}  VLM={args.model}  prompt={args.prompt_ver}\n\n')
        fh.write('\n\n'.join(blocks) + '\n')

    run_id = time.strftime('%Y%m%d%H%M%S')
    if args.emit_chunks:
        os.makedirs(args.emit_chunks, exist_ok=True)
        rows = []
        for f in sorted(figures, key=lambda x: (x['page'], x['n'])):
            L = [f"**图注（原文）**：{f['caption']}"]
            if f.get('fig_labels'):
                L.append('**图内标注**：' + '、'.join(f['fig_labels']))
            if f['text_refs']:
                L.append('**正文引用**：')
                L += [f'- {r}' for r in f['text_refs']]
            v = f.get('vlm') or {}
            if v.get('figure_type'):
                L.append(f"**图类型**：{v['figure_type']}")
            if v.get('description'):
                L.append(f"**图像内容**：{v['description']}")
            if v.get('trend'):
                L.append(f"**趋势/结论**：{v['trend']}")
            if v.get('data_points'):
                L.append('**关键数据**：' + '；'.join(map(str, v['data_points'])))
            L.append(f"**图片文件**：{f['file']}")
            body = '\n'.join(L)
            content = f'[{base} · Figure {f["n"]}(第 {f["page"]} 页)]\n' + body
            rows.append({
                'chunk_id': hashlib.sha256(f'{base}|fig{f["n"]}|{body}'.encode()).hexdigest()[:16],
                'section': f'Figure {f["n"]}', 'kind': 'figure',
                'tokens': len(content) // 4, 'content': content
            })
        with open(os.path.join(args.emit_chunks, base + '.jsonl'), 'w', encoding='utf-8') as fh:
            for r in rows:
                fh.write(json.dumps(r, ensure_ascii=False) + '\n')
        print(json.dumps({'emit_chunks': os.path.join(args.emit_chunks, base + '.jsonl'),
                          'figure_chunks': len(rows)}, ensure_ascii=False), file=sys.stderr)

    report = {
        'run_id': run_id, 'pdf': args.pdf, 'md': args.md, 'pages': len(doc),
        'figures': len(figures),
        'with_caption': sum(1 for f in figures if f['caption']),
        'with_text_refs': sum(1 for f in figures if f['text_refs']),
        'fully_bound': sum(1 for f in figures if f['caption'] and f['text_refs']),
        'crop': {
            'embedded': sum(1 for f in figures if f['source'] == 'embedded'),
            'render': sum(1 for f in figures if f['source'] == 'render'),
            'ink': sum(1 for f in figures if f['crop_mode'] == 'ink'),
            'heuristic': sum(1 for f in figures if f['crop_mode'] == 'heuristic'),
            'prose_bleed_total': sum(f['prose_bleed'] for f in figures),
            'reasons': [f['crop_meta'].get('reason') for f in figures if f['crop_mode'] == 'heuristic']
        },
        'fig_labels': sum(len(f.get('fig_labels') or []) for f in figures),
        'vlm': vlm_stats, 'model': args.model, 'prompt_ver': args.prompt_ver,
        'derived': out_md,
        'detail': [{'n': f['n'], 'page': f['page'], 'sha': f['sha'][:12], 'size': f'{f["w"]}x{f["h"]}',
                    'source': f['source'], 'crop_mode': f['crop_mode'], 'col_rule': f['col_rule'],
                    'prose_bleed': f['prose_bleed'], 'labels': len(f.get('fig_labels') or []),
                    'refs': len(f['text_refs']), 'vlm': bool(f.get('vlm'))} for f in figures]
    }
    rp = os.path.join(reports, f'figrun_{run_id}_{doc_id[:8]}.json')
    with open(rp, 'w', encoding='utf-8') as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
