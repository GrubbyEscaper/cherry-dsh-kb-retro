#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
formula_restore.py — 公式恢复（分流方案）

通道 A：独立/编号公式  → 本地 ONNX（rapid_latex_ocr）
通道 B：行内公式       → VLM（带上下文句子，输出 LaTeX + 一句解释）

产物：<out>/formulas/<doc_id>.json
      [{page, kind, latex, explanation, raw, bbox, src}]
后续由 chunker/publish 阶段把 raw 替换成 $$latex$$ + 解释。

用法:
  python formula_restore.py <pdf> --out DIR [--limit N] [--no-vlm] [--model qwen3-vl-plus]
"""
import sys, os, re, json, hashlib, argparse, base64, urllib.request, time
import pymupdf as fitz

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import fig_geom          # 图区几何：剔除"图内标注"，与裁图端共用同一套边界判断

for s in (sys.stdout, sys.stderr):
    try: s.reconfigure(encoding='utf-8', errors='replace')
    except Exception: pass

CORE = set('=≈≡∝∑∫∏√±∓∂∇<>')
MATH_CHARS = set('=∑∫∏√∞≈≠≤≥±×÷⊗⊕†‡∂∇αβγδεζηθικλμνξοπρστυφχψωΓΔΘΛΞΠΣΦΨΩ→←↔⟨⟩⋅·∘∼')
EQ_NUM = re.compile(r'\(\s*[A-Z]?\d{1,3}\s*\)\s*$')
WORD = re.compile(r'[A-Za-z]{3,}')
# P0-1 页脚刊号戳不是公式：0031-9007=20=125(12)=126402(6)
JUNK_STAMP = re.compile(r'\d{3,4}-\d{4}[=/ -]\d{1,4}')
# P0-2【已作废，任何情况都不要重新引入】：
#   z^{-2}/5 是**正确**写法。2026-12-10 核对 PRL 125, 126402 原文（用户查证字号）：
#   "-2" 为小字号上标（z 的指数），"/5" 为正常字号正文，语义是「该项除以 5」；
#   PDF 文本层只是把 "/" 抽成了 "="。故 "z−2=5" ⇒ z^{-2}/5，
#   不许合并成 z^{-2/5}（曾误判为分数指数拆分缺陷，已纠正）。

DISPLAY_ONLY = False   # C 方案：只处理编号公式
HIGH_VALUE = False     # D 方案：只处理高价值行内公式
MIN_OPS = 2            # D：至少几个运算符
MAX_WORDS = 8          # D：最多几个英文实词
MAX_WORDS_LONG = 20    # 非 D 模式：一行里运算符≥3 时放宽实词上限（救被 CP1252 吞掉 = 的长行）
# CP1252 形变：/ → ¼、− → U+2212。判据副本归一化后，d472 这类“整篇无 ASCII =”的文献才不会漏检
GLYPH_FIX = str.maketrans({'¼': '=', '\u2212': '-', '\u2013': '-', '\u2014': '-'})
RE_CITE = re.compile(r'(Eq\.|Eqs\.|Fig\.|Figs\.|Table|Ref\.|Refs\.|Sec\.|Supplemental)')


def balanced(latex):
    """括号/花括号是否配平：用来判断行截图是否把公式切断"""
    pairs = {'{': '}', '(': ')', '[': ']'}
    st, esc = [], False
    for ch in latex:
        if esc:
            esc = False
            continue
        if ch == '\\':
            esc = True
            continue
        if ch in pairs:
            st.append(pairs[ch])
        elif ch in ')}]':
            if not st or st.pop() != ch:
                return False
    return not st


# 行截图被切断时，VLM 常用省略号代替被裁掉的部分（括号往往仍然配平）
RE_ELLIPSIS = re.compile(r'\\(cdots|ldots|dots)|…|\.\.\.')


def incomplete(latex):
    """判断公式是否可能被裁切：括号不配平，或含省略号，或以逗号/运算符收尾"""
    if not latex:
        return True
    if not balanced(latex):
        return True
    if RE_ELLIPSIS.search(latex):
        return True
    return latex.rstrip().endswith((',', '+', '-', '=', '/', '\\'))


RE_INEQ = re.compile(r'(<=|>=|\\leq|\\geq|\\le\b|\\ge\b|\\ll|\\gg|<|>)')


def inequality_only(latex):
    """纯不等式片段（没有任何等号），如 r_1 < r < r_2 —— D 集里降级不收"""
    return bool(RE_INEQ.search(latex)) and '=' not in latex.replace('\\geq', '').replace('\\leq', '')


def informative(latex):
    """最小信息量门槛：太短的符号串、无关系符的碎片（\sigma_{\mu=0,x,y,z}、y=1,y=L_y）都不算高价值公式"""
    l = latex.strip()
    if len(l) < 8:
        return False
    if re.search(r'=|\\frac|\\sqrt|\\sum|\\int|\\propto|\\equiv|\\to|\\approx|\\pm|\\mp', l):
        return True
    # 没有关系符时，至少要够长、带运算结构、且有 ≥2 个不同变量
    bare = re.sub(r'\\[A-Za-z]+', ' ', l)
    if len(l) >= 12 and re.search(r'[+\-]|\\times|\\cdot|/|\^|_', l):
        return len(set(re.findall(r'[A-Za-z]', bare))) >= 2
    return False

PROMPT = """这是一张学术论文里的**文本行截图**，其中混有正文和一个或几个数学公式。
请只输出图中的数学公式，用 LaTeX 表示，并给一句中文解释。

严格要求：
1. 忽略英文散文，不要转写成 \\mathrm{...}
2. 符号必须忠实：ψ 不要写成 vartheta，σ_x 不要写成 sigma_x
3. 若图中没有可识别公式，latex 返回空字符串

只输出 JSON：
{"latex": "...", "explanation": "这句话在讲什么（中文，≤30字）"}"""


def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


def line_text(ln):
    return ''.join(sp.get('text', '') for sp in ln.get('spans', []))


def classify(page, figs=None, labels=None):
    """把页面上含公式的行分成 display / inline 两类

    figs   : fig_geom.figures_on_page(page) 的结果。落进图区的行是**图内标注**
             （坐标轴、子图标号、面板里写着的参数式），不是正文公式：
             它们不进公式集，改写进 labels[图号] 供图块合并。
    labels : dict，传入则被填充 {图号: [标注文本, ...]}
    """
    out = []
    lines = []
    for b in page.get_text('dict')['blocks']:
        if b.get('type') != 0:
            continue
        for ln in b.get('lines', []):
            t = line_text(ln).strip()
            if not t:
                continue
            lines.append({'text': t, 'rect': fitz.Rect(ln['bbox'])})
    for i, ln in enumerate(lines):
        t = ln['text']
        if JUNK_STAMP.search(t):
            continue
        # 文本层把 / 抽成 ¼、− 抽成 U+2212：只对“判据用的副本”归一化，raw 保持原样以便回填定位
        tn = t.translate(GLYPH_FIX)
        core = sum(1 for c in tn if c in CORE)
        if core == 0:
            continue
        words = len(WORD.findall(tn))
        numbered = bool(EQ_NUM.search(tn))
        # 通道 A 只收「真正像编号公式」的行：编号收尾 + 几乎不含英文词 + 至少两个运算符
        # 且不得含 Eq./Fig./Table/Ref./Sec. 这类引用词——否则正文句子会被 ONNX 吐成垃圾 array
        mostly_math = words <= 1 and not RE_CITE.search(tn)
        if numbered and mostly_math and core >= 2 and len(t) <= 200:
            kind = 'display'
        elif DISPLAY_ONLY:
            continue
        elif 1 <= words <= (MAX_WORDS_LONG if core >= 3 else 12):
            # D 方案：只留「运算符足够多、正文词足够少」的高价值行内公式
            if HIGH_VALUE and (core < MIN_OPS or words > MAX_WORDS):
                continue
            kind = 'inline'
        else:
            continue
        ctx = ''
        if kind == 'inline':
            prev = lines[i - 1]['text'] if i > 0 else ''
            nxt = lines[i + 1]['text'] if i + 1 < len(lines) else ''
            ctx = (prev[-120:] + ' ' + nxt[:120]).strip()
        # 跨行公式：把续行并进裁剪框与 raw（apply 是空白不敏感匹配，合并后仍能定位）
        if kind == 'inline':
            grect, gtext, merged = group_rect(lines, i)
        else:
            grect, gtext, merged = ln['rect'], t, 0
        # 图内标注判定：整行落在图区里 → 不是公式，归到该图
        hit = fig_hit(grect, figs) if figs else None
        if hit is not None:
            if hit['where'] == 'rect' and labels is not None:
                lst = labels.setdefault(hit['n'], [])
                clean = re.sub(r'\s+', ' ', gtext).strip()[:80]
                if clean and clean not in lst and len(lst) < 15 and len(WORD.findall(clean)) <= 8:
                    lst.append(clean)
            continue
        out.append({'kind': kind, 'text': gtext, 'rect': grect, 'context': ctx,
                    'page': page.number + 1, 'ops': core, 'words': words, 'merged': merged})
    return out


def fig_hit(rect, figs, min_frac=0.5):
    """行矩形至少有 min_frac 落在某个图范围内 → {'n':图号,'where':'rect'|'rect_cap'}

    rect      图区（图注上方）→ 这行是图内标注，要并进图块
    rect_cap  图注块本身      → 这行是图注里的参数描述，已作为"图注"进图块，直接丢弃
    """
    for f in figs:
        for where in ('rect', 'rect_cap'):
            fr = f.get(where)
            if fr is None:
                continue
            inter = rect & fr
            if inter.is_empty or inter.get_area() <= 0:
                continue
            if inter.get_area() / max(rect.get_area(), 1.0) >= min_frac:
                return {'n': f['n'], 'where': where}
    return None


CONT_TAIL = (',', '+', '-', '=', '/', ';', '\u2212', '\uff0b', '&')
CONT_HEAD = ('+', '-', '=', '/', '\u00d7', '\u00b1', '\u2212', ')', ']', '}')


def group_rect(lines, i, max_extra=2):
    """跨行公式：行尾是运算符/逗号、括号未配平、或下一行以运算符/右括号开头时，
    把续行的 bbox 并进来（最多 max_extra 行）。返回 (rect, 合并文本, 并入行数)"""
    rect = fitz.Rect(lines[i]['rect'])
    text = lines[i]['text']
    j, extra = i, 0
    while extra < max_extra and j + 1 < len(lines):
        cur = lines[j]['text'].rstrip()
        nxt = lines[j + 1]['text'].lstrip()
        # 守卫：下一行本身必须“像数学”，否则正文以逗号结尾也会被误并进来
        nxt_math = any(c in CORE or c in MATH_CHARS for c in nxt)
        head_cont = (nxt[:1] in CONT_HEAD) or nxt.startswith(('\\', '（', '('))
        nxt_ok = nxt_math and (len(WORD.findall(nxt)) <= 6 or head_cont)
        cont = nxt_ok and (cur.endswith(CONT_TAIL) or not balanced(cur) or head_cont)
        if not cont:
            break
        j += 1
        extra += 1
        rect = rect | fitz.Rect(lines[j]['rect'])
        text = text + ' ' + lines[j]['text']
    return rect, text, extra


def render(page, rect, path, dpi=300, pad=8):
    clip = fitz.Rect(rect.x0 - pad, rect.y0 - pad, rect.x1 + pad, rect.y1 + pad)
    pix = page.get_pixmap(clip=clip, dpi=dpi)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    pix.save(path)
    return path


def vlm_line(png, context, model, api_key, base_url):
    with open(png, 'rb') as f:
        b64 = base64.b64encode(f.read()).decode()
    ask = PROMPT + (f'\n\n上下文（仅供理解，不要输出）：{context[:400]}' if context else '')
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": "data:image/png;base64," + b64}},
            {"type": "text", "text": ask}]}],
        "temperature": 0.1
    }
    req = urllib.request.Request(base_url.rstrip('/') + '/chat/completions',
                                 data=json.dumps(payload).encode(),
                                 headers={'Content-Type': 'application/json',
                                          'Authorization': 'Bearer ' + api_key})
    with urllib.request.urlopen(req, timeout=120) as r:
        body = json.loads(r.read().decode())
    txt = body['choices'][0]['message']['content']
    m = re.search(r'\{[\s\S]*\}', txt)
    data = json.loads(m.group(0)) if m else {"latex": "", "explanation": ""}
    return data, body.get('usage', {})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('pdf')
    ap.add_argument('--out', default=r'kb_store')
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--no-vlm', action='store_true')
    ap.add_argument('--model', default='qwen3-vl-plus')
    ap.add_argument('--prompt-ver', default='fv1')
    ap.add_argument('--latex-model-dir', default=r'kb_store\models\latexocr')
    ap.add_argument('--display-only', action='store_true', help='C 方案：只处理编号公式，跳过行内公式')
    ap.add_argument('--high-value', action='store_true', help='D 方案：只处理运算符>=2 且实词<=8 的行内公式')
    ap.add_argument('--min-ops', type=int, default=2)
    ap.add_argument('--max-words', type=int, default=8)
    ap.add_argument('--no-fig-filter', action='store_true',
                    help='对照用：不剔除落在图区里的"图内标注"')
    a = ap.parse_args()
    global DISPLAY_ONLY, HIGH_VALUE, MIN_OPS, MAX_WORDS
    DISPLAY_ONLY = a.display_only
    HIGH_VALUE = a.high_value
    MIN_OPS = a.min_ops
    MAX_WORDS = a.max_words

    doc = fitz.open(a.pdf)
    base = os.path.splitext(os.path.basename(a.pdf))[0]
    doc_id = hashlib.sha256(base.encode()).hexdigest()[:16]
    figdir = os.path.join(a.out, 'staging', 'formula_imgs', doc_id)
    cachedir = os.path.join(a.out, 'cache', 'formula')
    outdir = os.path.join(a.out, 'formulas')
    for d in (figdir, cachedir, outdir):
        os.makedirs(d, exist_ok=True)

    api_key = os.environ.get('DASHSCOPE_API_KEY', '')
    base_url = os.environ.get('DASHSCOPE_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1')

    # 懒加载本地 OCR
    ocr = None
    md = a.latex_model_dir
    if all(os.path.exists(os.path.join(md, f)) for f in
           ('image_resizer.onnx', 'encoder.onnx', 'decoder.onnx', 'tokenizer.json')):
        from rapid_latex_ocr import LaTeXOCR
        ocr = LaTeXOCR(image_resizer_path=os.path.join(md, 'image_resizer.onnx'),
                       encoder_path=os.path.join(md, 'encoder.onnx'),
                       decoder_path=os.path.join(md, 'decoder.onnx'),
                       tokenizer_json=os.path.join(md, 'tokenizer.json'))
        print('本地 OCR 就绪', flush=True)
    else:
        print('!! 本地模型不全，跳过通道 A', flush=True)

    items, stats = [], {'display': 0, 'inline': 0, 'ocr_ok': 0, 'ocr_fail': 0,
                        'vlm_ok': 0, 'vlm_fail': 0, 'tokens': 0, 'dropped_low_value': 0,
                        'fig_labels_excluded': 0}
    labels_by_fig = {}
    for pno in range(len(doc)):
        page = doc[pno]
        figs = [] if a.no_fig_filter else fig_geom.figures_on_page(page)
        for k, f in enumerate(classify(page, figs, labels_by_fig), 1):
            if a.limit and len(items) >= a.limit:
                break
            png = render(page, f['rect'], os.path.join(figdir, f'p{pno+1:02d}_{f["kind"]}_{k}.png'))
            rec = {'page': pno + 1, 'kind': f['kind'], 'raw': re.sub(r'\s+', ' ', f['text'])[:300],
                   'context': f['context'][:300], 'latex': '', 'explanation': '', 'src': '',
                   'ops': f['ops'], 'words': f['words'], 'merged': f.get('merged', 0)}
            key = f"{sha(png)}_{a.model if f['kind']=='inline' else 'onnx'}_{a.prompt_ver}"
            cp = os.path.join(cachedir, key + '.json')
            if os.path.exists(cp):
                rec.update(json.load(open(cp, encoding='utf-8')))
                # 缓存里若存着被裁切的旧结果，重问一次并覆盖缓存，避免旧缺陷永久固化
                if f['kind'] == 'inline' and not a.no_vlm and api_key and incomplete(rec.get('latex', '')):
                    try:
                        png2 = render(page, f['rect'], os.path.join(
                            figdir, f'p{pno+1:02d}_inline_{k}_retry.png'), pad=40)
                        d2, u2 = vlm_line(png2, f['context'], a.model, api_key, base_url)
                        stats['tokens'] += u2.get('total_tokens', 0)
                        l2 = (d2.get('latex') or '').strip()
                        rec['latex_retry'] = True
                        if (l2 and not incomplete(l2)) or len(l2) > len(rec.get('latex', '')):
                            rec.update(latex=l2, explanation=d2.get('explanation', ''), src='vlm-retry')
                        json.dump(rec, open(cp, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
                    except Exception as e:
                        rec['latex_retry_error'] = str(e)[:80]
            elif f['kind'] == 'display' and ocr:
                try:
                    res = ocr(png)
                    latex = res[0] if isinstance(res, tuple) else str(res)
                    rec.update(latex=latex, src='onnx', explanation='')
                    stats['ocr_ok'] += 1
                except Exception as e:
                    rec.update(latex='', src='onnx-error')
                    stats['ocr_fail'] += 1
                json.dump(rec, open(cp, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
            elif f['kind'] == 'inline' and not a.no_vlm and api_key:
                try:
                    data, usage = vlm_line(png, f['context'], a.model, api_key, base_url)
                    latex = (data.get('latex') or '').strip()
                    stats['tokens'] += usage.get('total_tokens', 0)
                    # 行截图可能把跨行公式切断（括号不配平 / 出现省略号）→ 只在重试时用大留白
                    if latex and incomplete(latex):
                        png2 = render(page, f['rect'], os.path.join(
                            figdir, f'p{pno+1:02d}_{f["kind"]}_{k}_retry.png'), pad=40)
                        d2, u2 = vlm_line(png2, f['context'], a.model, api_key, base_url)
                        stats['tokens'] += u2.get('total_tokens', 0)
                        l2 = (d2.get('latex') or '').strip()
                        rec['latex_retry'] = True
                        # 优先接受不再残缺的版本；否则取更长的那个
                        if (l2 and not incomplete(l2)) or len(l2) > len(latex):
                            data, latex = d2, l2
                    rec.update(latex=latex, explanation=data.get('explanation', ''), src='vlm')
                    stats['vlm_ok'] += 1
                except Exception as e:
                    rec.update(latex='', src='vlm-error:' + str(e)[:80])
                    stats['vlm_fail'] += 1
                json.dump(rec, open(cp, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
            # D 集后置过滤：太短的符号串与纯不等式片段不收（回填阶段再来就晚了）
            if HIGH_VALUE and rec.get('latex') and (
                    not informative(rec['latex']) or inequality_only(rec['latex'])):
                stats['dropped_low_value'] += 1
                continue
            stats[f['kind']] += 1
            items.append(rec)
            if rec['latex']:
                print(f"  p{rec['page']} {rec['kind']:7s} {rec['src']:4s} -> {rec['latex'][:110]}", flush=True)

    # 写者约定（2026-12-11 与知识库管理员共识）：
    #   formulas/<doc_id>.json      = 全量抽取结果，唯一权威证据，只由非筛选运行写
    #   formulas/<doc_id>.d.json    = 按 D 判据（ops>=2 & words<=8）筛选后的子集，
    #                                 不得覆盖上者，否则原始条目与误报审计会丢失
    stats['fig_labels_excluded'] = sum(len(v) for v in labels_by_fig.values())
    suffix = '.d' if HIGH_VALUE else ''
    path = os.path.join(outdir, doc_id + suffix + '.json')
    json.dump({'doc_id': doc_id, 'pdf': a.pdf, 'filter': 'D' if HIGH_VALUE else 'full',
               'stats': stats, 'items': items},
              open(path, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)

    # 图内标注写盘：与图块合并在 fig_to_chunks 侧完成（图号对齐那一步本该由图的写者做）
    flab = os.path.join(a.out, 'staging', 'figlabels')
    os.makedirs(flab, exist_ok=True)
    json.dump({'doc_id': doc_id, 'pdf': a.pdf,
               'figures': {str(n): {'labels': v} for n, v in sorted(labels_by_fig.items())}},
              open(os.path.join(flab, doc_id + '.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=2)
    print(json.dumps({'doc_id': doc_id, 'out': path, **stats}, ensure_ascii=False))


if __name__ == '__main__':
    main()
