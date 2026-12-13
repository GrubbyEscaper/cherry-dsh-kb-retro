#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
pdf_norm.py — 把 PDF 直抽文本归一化成 chunker 能吃的 markdown 结构

做四件事：
  1. 去掉页标记与印刷页眉页脚（同一短行重复出现 ≥3 次判为 running head）
  2. 从 References / Bibliography 处截断（参考文献不进索引）
  3. 识别章节标题（I. / A. / ABSTRACT / REFERENCES 等）→ 标成 ## 标题
  4. 落成 <target>/<doc_id>/document.md，可直接喂 chunker.py
"""
import sys, os, re, json, hashlib, argparse
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pdf_text as P

HEAD_RE = re.compile(r'^(?:[IVXLC]{1,5}\.\s+[A-Z][A-Za-z0-9 ,\-:&/()\'’]{2,70}'
                     r'|[A-Z]\.\s+[A-Z][A-Za-z0-9 ,\-:&/()\'’]{2,70}'
                     r'|(?:ABSTRACT|INTRODUCTION|CONCLUSIONS?|SUMMARY|APPENDIX(?:\s+[A-Z])?|METHODS|ACKNOWLEDGMENTS?))\s*$')
# 行内标题：'I. INTRODUCTION Internal and crystalline…' → 标题 + 正文
HEAD_INLINE = re.compile(r'^((?:[IVXLC]{1,5}\.|[A-Z]\.)\s+[A-Z][A-Za-z ]{2,60})(?=\s+[a-z“"(\u201c])')
REF_HEAD = re.compile(r'^(?:REFERENCES?|BIBLIOGRAPHY|REFERENCES AND NOTES|WORKS CITED)\b', re.I)

NATURE_HEADS = {'abstract', 'introduction', 'results', 'discussion', 'methods', 'conclusion',
                'conclusions', 'summary', 'background', 'acknowledgements', 'acknowledgments',
                'experiment', 'experiments', 'theory', 'model', 'appendix'}
ALLCAPS_HEAD = re.compile(r'^[A-Z][A-Z0-9 &\-:,\.\(\)\'/]{5,70}$')
REFLINE = re.compile(r'^(?:\[\d{1,3}\]\s|\d{1,3}\.\s+[A-Z][a-z]+\s*,)|\(\d{4}\)\s*[\.,]?\s*\d*\s*[–-]?\s*\d*')


def looks_like_caption(s):
    return bool(re.match(r'^(?:\|*\s*)?(?:\**\s*)?(?:figure|fig\.|table|图|表)\s*[A-Z]?\s*[S]?\d', s, re.I))


def is_heading(s):
    t = s.strip()
    if not (3 <= len(t) <= 70) or looks_like_caption(t):
        return False
    if t.rstrip('.:').lower() in NATURE_HEADS:
        return True
    if re.match(r'^[IVXLC]{1,5}\.\s+[A-Z]', t):
        return True
    if re.match(r'^[A-Z]\.\s+[A-Z]', t) and len(t) <= 70:
        return True
    if ALLCAPS_HEAD.match(t) and not re.match(r'^(?:DOI|PHYSICAL REVIEW|NATURE|SCIENCE|VOL)', t):
        return True
    return False


def find_refs_cut(lines):
    """先找 References 标题；找不到就用『窗口密度』定位：
    在后 35% 内滑动 12 行窗口，若其中 ≥4 行像文献条目且含 [n]/编号型条目，则切到该窗口首个条目行。"""
    for i, l in enumerate(lines):
        if REF_HEAD.match(l.strip()):
            return i, 'heading'
    n = len(lines)
    start = int(n * 0.35)
    NUM_ENTRY = re.compile(r'^(?:\[\d{1,3}\]|\d{1,3}\.\s+[A-Z])')
    for i in range(start, n - 12):
        win = [lines[j].strip() for j in range(i, i + 12)]
        hits = sum(1 for w in win if REFLINE.match(w))
        if hits >= 4 and any(NUM_ENTRY.match(w) for w in win):
            # 回退到窗口内第一个编号条目行
            for j in range(i, i + 12):
                if NUM_ENTRY.match(lines[j].strip()):
                    return j, f'dense-window({hits}/12)'
            return i, f'dense-window({hits}/12)'
    return -1, None
PAGENO = re.compile(r'^\s*(?:\d{1,3}|[A-Z]{0,2}\d{4,6}\s*-\s*\d{1,3})\s*$')
FOOTER = re.compile(r'(doi\.org/|https?://|©|\bDownloaded from\b|^\d{4}-\d{4}[/=]\d{2})', re.I)


def clean_lines(text):
    lines = [l.rstrip() for l in text.split('\n')]
    # 去页标记
    lines = ['' if l.startswith('<!-- page') else l for l in lines]
    # 统计短行出现频次 → running head
    from collections import Counter
    short = Counter(l.strip() for l in lines if 0 < len(l.strip()) <= 90)
    running = {s for s, n in short.items() if n >= 3}
    out = []
    for l in lines:
        s = l.strip()
        if s in running:
            continue
        if PAGENO.match(s):
            continue
        if FOOTER.search(s) and len(s) < 160:
            continue
        out.append(l)
    return out


def to_markdown(lines, title):
    cut_at, how = find_refs_cut(lines)
    kept = lines[:cut_at] if cut_at >= 0 else lines
    body = []
    for l in kept:
        s = l.strip()
        if not s:
            body.append('')
            continue
        m = HEAD_INLINE.match(s)
        if m:
            body.append('## ' + m.group(1).strip())
            body.append('')
            rest = s[m.end():].strip()
            if rest:
                body.append(rest)
            continue
        if is_heading(s):
            body.append('## ' + s.rstrip('.'))
            body.append('')
            continue
        body.append(s)
    text = '\n'.join(body)
    text = re.sub(r'\n{3,}', '\n\n', text)
    head = f'[doc: {title} | target: auto | pdfnorm-1.1]\n\n'
    return head + text.strip() + '\n', how


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('pdfs', nargs='+')
    ap.add_argument('--out', default=r'kb_store\staging\pdfnorm')
    ap.add_argument('--target', default='main')
    a = ap.parse_args()
    for s in (sys.stdout, sys.stderr):
        try: s.reconfigure(encoding='utf-8', errors='replace')
        except Exception: pass

    results = []
    for pdf in a.pdfs:
        if not os.path.exists(pdf):
            print('MISSING', pdf); continue
        title = os.path.splitext(os.path.basename(pdf))[0]
        doc_id = hashlib.sha256(title.encode()).hexdigest()[:16]
        text, pages = P.extract(pdf)
        lines = clean_lines(text)
        md, refs_how = to_markdown(lines, title)
        d = os.path.join(a.out, a.target, doc_id)
        os.makedirs(d, exist_ok=True)
        open(os.path.join(d, 'document.md'), 'w', encoding='utf-8').write(md)
        chars = len(md)
        results.append({'title': title, 'doc_id': doc_id, 'pages': pages,
                        'chars': chars, 'chars_per_page': round(chars / pages),
                        'refs_cut': refs_how, 'headings': len(re.findall(r'(?m)^## ', md))})
        print(f'  {title[:52]:52s} p={pages:2d} {chars:6d}字 标题={results[-1]["headings"]:2d} 截断={refs_how}')
    print(json.dumps({'docs': len(results), 'out': a.out}, ensure_ascii=False))


if __name__ == '__main__':
    main()
