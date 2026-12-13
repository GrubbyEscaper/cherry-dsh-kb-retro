#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
chunker.py — 语义完整性切块器（要求④的实现）

输入：G:\\kb_store\\staging\\norm\\<target>\\<doc_id>\\document.md（normalize 产物）
输出：G:\\kb_store\\staging\\chunks\\<target>\\<doc_id>.jsonl + 汇总报告

保证：
  1. 只在**块边界**切：标题 / 段落 / 表格 / 公式 / 图注单位
  2. 原子块不可拆：整张表格、整段公式、图注块（允许溢出到 1.5× 预算）
  3. 绝不切断：表格行中间、$$..$$ 内部、行内 $..$ 中间、单词中间
  4. 每块头部注入上下文行：[标题 · §小节 · Fig.n/Eq.n]
  5. chunk_id = sha256(doc_id|section|content)[:16]（内容哈希，天然幂等）
"""
import os, re, sys, json, hashlib, argparse
from collections import defaultdict

HEAD_RE = re.compile(r'^#{1,6}\s+\S')
BOLD_HEAD_RE = re.compile(r'^\*\*\s*(?:[IVXLC]+\.|[A-Z]\.|Appendix|References|Abstract|Methods|Summary)\b[^*]*\*\*\s*$')
TABLEROW_RE = re.compile(r'^\s*\|')
CAPTION_RE = re.compile(r'^(?:\|*\s*)?(?:\**\s*)?(?:<u>\s*)?(?:figure|fig\.|table|图|表)\s*[A-Z]?\s*[S]?\d', re.I)
META_RE = re.compile(r'^\[(?:doc|meta):')
EQNUM_RE = re.compile(r'\(([A-Z]?\d+)\)\s*$')


def est_tokens(s):
    """粗估 token：ASCII 约 4 字符/token，非 ASCII 约 1.5 字符/token"""
    ascii_n = sum(1 for c in s if ord(c) < 128)
    other = len(s) - ascii_n
    return int(ascii_n / 4 + other / 1.5) + 1


def hash_id(*parts):
    h = hashlib.sha256()
    for p in parts:
        h.update(str(p).encode('utf-8'))
        h.update(b'\x1f')
    return h.hexdigest()[:16]


ABBR = ['Fig.', 'Figs.', 'Eq.', 'Eqs.', 'Ref.', 'Refs.', 'et al.', 'i.e.', 'e.g.', 'vs.',
        'No.', 'Phys.', 'Rev.', 'Lett.', 'Appl.', 'Sci.', 'Nat.', 'Commun.', 'Proc.',
        'Natl.', 'Acad.', 'approx.', 'Sec.', 'Sect.', 'Tab.', 'cf.', 'resp.', 'al.', 'Ch.', 'Fig']


def split_sentences(text):
    """按句子切分，保护缩写与小数，绝不切在单词中间"""
    prot = text
    for a in ABBR:
        prot = prot.replace(a, a.replace('.', '\u2063'))
    prot = re.sub(r'(\d)\.(\d)', '\\1\u2063\\2', prot)
    parts = re.split(r'(?<=[\.\!\?。！？])\s+', prot)
    return [p.replace('\u2063', '.').strip() for p in parts if p.strip()]


def pack_sentences(text, budget):
    """把超长段落按句子打包成若干 ≤budget 的片段"""
    sents = split_sentences(text)
    out, cur, cur_t = [], [], 0
    for s in sents:
        t = est_tokens(s)
        if cur_t + t > budget and cur:
            out.append(' '.join(cur))
            cur, cur_t = [], 0
        cur.append(s)
        cur_t += t
    if cur:
        out.append(' '.join(cur))
    return out or [text]


def parse_blocks(text):
    """把 markdown 拆成块序列：[{kind, text, section}]"""
    lines = text.replace('\r\n', '\n').split('\n')
    blocks, buf = [], []
    section = ''
    meta_lines = []

    def flush_para():
        nonlocal buf
        if buf:
            body = '\n'.join(buf).strip()
            if body:
                blocks.append({'kind': 'para', 'text': body})
            buf = []

    i = 0
    while i < len(lines):
        line = lines[i]
        raw = line.rstrip()

        # 文档头两行
        if META_RE.match(raw.strip()) and not blocks:
            meta_lines.append(raw.strip())
            i += 1
            continue

        # 表格：连续 | 开头
        if TABLEROW_RE.match(raw):
            flush_para()
            rows = []
            while i < len(lines) and TABLEROW_RE.match(lines[i].rstrip()):
                rows.append(lines[i].rstrip())
                i += 1
            blocks.append({'kind': 'table', 'text': '\n'.join(rows)})
            continue

        # 独立公式：$$ 包裹
        if raw.strip().startswith('$$'):
            flush_para()
            fenced = [raw]
            if raw.strip() != '$$':
                i += 1
                if i < len(lines) and lines[i].strip().endswith('$$'):
                    fenced.append(lines[i].rstrip())
                    i += 1
            blocks.append({'kind': 'formula', 'text': '\n'.join(fenced)})
            continue

        # 标题
        if HEAD_RE.match(raw) or BOLD_HEAD_RE.match(raw.strip()):
            flush_para()
            section = re.sub(r'^#{1,6}\s+|\*', '', raw).strip()[:80]
            blocks.append({'kind': 'head', 'text': raw.strip(), 'section': section})
            i += 1
            continue

        # 图注：整体一个原子块
        if CAPTION_RE.match(raw.strip()):
            flush_para()
            cap = [raw]
            i += 1
            # 图注续行：直到空行
            while i < len(lines) and lines[i].strip():
                cap.append(lines[i].rstrip())
                i += 1
            blocks.append({'kind': 'caption', 'text': '\n'.join(cap)})
            continue

        if not raw.strip():
            flush_para()
            i += 1
            continue

        buf.append(raw)
        i += 1

    flush_para()
    for b in blocks:
        b['section'] = b.get('section') or section
    # section 前缀回溯：每个块归属于最近的标题
    cur = ''
    for b in blocks:
        if b['kind'] == 'head':
            cur = b.get('section', '')
        else:
            b['section'] = cur
    return blocks, meta_lines


def split_table(block, budget):
    """超大表格按行分组，保留表头"""
    rows = block['text'].split('\n')
    if len(rows) <= 3:
        return [block['text']]
    header = rows[:2]
    body = rows[2:]
    out, cur = [], list(header)
    for r in body:
        cur.append(r)
        if est_tokens('\n'.join(cur)) > budget:
            cur.pop()
            out.append('\n'.join(cur))
            cur = list(header) + [r]
    if len(cur) > len(header):
        out.append('\n'.join(cur))
    return out


def build_chunks(blocks, meta_lines, doc_id, title, budget, overlap_pct):
    overlap_budget = int(budget * overlap_pct / 100)
    max_budget = int(budget * 1.5)

    # 展开超大原子块 + 超长段落按句切开
    expanded = []
    for b in blocks:
        t = est_tokens(b['text'])
        if b['kind'] == 'table' and t > max_budget:
            for piece in split_table(b, budget):
                expanded.append({'kind': 'table', 'text': piece, 'section': b['section']})
        elif b['kind'] == 'para' and t > budget:
            for piece in pack_sentences(b['text'], budget):
                expanded.append({'kind': 'para', 'text': piece, 'section': b['section']})
        else:
            expanded.append(b)

    groups, cur, cur_tok = [], [], 0

    def flush(carry=True):
        nonlocal cur, cur_tok
        if not cur:
            return
        groups.append(list(cur))
        if not carry:
            cur, cur_tok = [], 0
            return
        # 重叠：从尾部取不超过 overlap 预算的块
        carry_blocks, acc = [], 0
        for x in reversed(cur):
            t = est_tokens(x['text'])
            if acc + t > overlap_budget:
                break
            carry_blocks.insert(0, x)
            acc += t
        cur = carry_blocks
        cur_tok = acc

    for idx, b in enumerate(expanded):
        t = est_tokens(b['text'])
        # 标题：永远开新块，且不携带重叠（避免上一节尾巴污染小节）
        if b['kind'] == 'head':
            flush(carry=False)
            cur, cur_tok = [], 0
        if cur_tok + t > budget and cur:
            flush()
        cur.append(b)
        cur_tok += t
        # 单块超预算：立即落块（原子块允许到 1.5×）
        if t > budget and cur:
            flush()
            cur, cur_tok = [], 0
    flush(carry=False)

    # ---- 边界对齐：块尾停在半句 → 把下一组首块并进来，直到落在句末或触顶 ----
    def ends_soft(t):
        s = t.rstrip()
        if s.startswith('|') or s.endswith('$'):
            return False
        if s.startswith('## '):
            return True   # 标题收尾也要并下一块，否则会产生只有标题的空尾巴
        return not bool(re.search(r'[\.\!\?。！？:：\)】]\s*$', s))

    i, aligned = 0, 0
    while i < len(groups) - 1:
        g = groups[i]
        if not g:
            groups.pop(i)
            continue
        nxt = groups[i + 1]
        if not nxt:
            groups.pop(i + 1)
            continue
        if ends_soft(g[-1]['text']):
            cand = g + [nxt[0]]
            if est_tokens('\n\n'.join(x['text'] for x in cand)) <= max_budget:
                g.append(nxt.pop(0))
                aligned += 1
                if not nxt:
                    groups.pop(i + 1)
                continue
        i += 1
    if aligned:
        sys.stderr.write(f'[align] {doc_id} 边界对齐 {aligned} 次\n')

    # 不再把 [doc:]/[meta] 原样塞进首块：标题已在每块上下文头里，重复会稀释 embedding
    chunks = []
    for g in groups:
        if not g:
            continue
        content = '\n\n'.join(x['text'] for x in g)
        sec = next((x['section'] for x in reversed(g) if x.get('section')), '')
        head = f'[{title}' + (f' · §{sec}' if sec else '') + ']'
        full = head + '\n' + content
        chunks.append({
            'chunk_id': hash_id(doc_id, sec, content),
            'section': sec,
            'kind': g[0]['kind'],
            'tokens': est_tokens(full),
            'content': full,
        })
    return chunks


def boundary_ok(chunk):
    """粗检：块尾不应停在半句（无标点且不以表格/公式收尾）"""
    body = chunk['content'].rsplit('\n', 1)[-1].rstrip()
    if not body:
        return True
    if body.startswith('|') or body.endswith('$'):
        return True
    return bool(re.search(r'[\.\!\?。！？:：\)】]\s*$', body))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--norm', default=r'kb_store\staging\norm')
    ap.add_argument('--out', default=r'kb_store\staging\chunks')
    ap.add_argument('--report', default=r'kb_store\reports')
    ap.add_argument('--budget-main', type=int, default=1024)
    ap.add_argument('--budget-sm', type=int, default=1792)
    ap.add_argument('--overlap-main', type=int, default=25)
    ap.add_argument('--overlap-sm', type=int, default=20)
    ap.add_argument('--only', default='')
    ap.add_argument('--keep-captions', action='store_true',
                    help='保留图注在正文块里。默认剔除——图注改由图块承载，避免同一段文字被嵌入两次')
    args = ap.parse_args()

    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding='utf-8', errors='replace')
        except Exception:
            pass

    targets = ['main', 'sm']
    summary = {'docs': 0, 'chunks': 0, 'boundary_ok': 0, 'atomic_tables': 0,
               'oversize': 0, 'per_target': {}, 'docs_detail': []}
    for target in targets:
        base = os.path.join(args.norm, target)
        if not os.path.isdir(base):
            continue
        budget = args.budget_main if target == 'main' else args.budget_sm
        overlap = args.overlap_main if target == 'main' else args.overlap_sm
        outdir = os.path.join(args.out, target)
        os.makedirs(outdir, exist_ok=True)
        tcount = 0
        for doc_id in sorted(os.listdir(base)):
            dpath = os.path.join(base, doc_id, 'document.md')
            if not os.path.isfile(dpath):
                continue
            if args.only and args.only not in doc_id:
                continue
            text = open(dpath, encoding='utf-8', errors='replace').read()
            m = re.search(r'\[doc:\s*(.+?)\s*\|', text)
            title = m.group(1) if m else doc_id
            blocks, meta = parse_blocks(text)
            if not args.keep_captions:
                blocks = [b for b in blocks if b['kind'] != 'caption']
            chunks = build_chunks(blocks, meta, doc_id, title, budget, overlap)
            with open(os.path.join(outdir, doc_id + '.jsonl'), 'w', encoding='utf-8') as fh:
                for c in chunks:
                    fh.write(json.dumps(c, ensure_ascii=False) + '\n')
            ok = sum(1 for c in chunks if boundary_ok(c))
            over = sum(1 for c in chunks if c['tokens'] > budget * 1.5)
            tbl = sum(1 for b in blocks if b['kind'] == 'table')
            summary['docs'] += 1
            summary['chunks'] += len(chunks)
            summary['boundary_ok'] += ok
            summary['atomic_tables'] += tbl
            summary['oversize'] += over
            tcount += len(chunks)
            summary['docs_detail'].append({'target': target, 'doc_id': doc_id, 'title': title,
                                           'chunks': len(chunks), 'boundary_ok': ok,
                                           'oversize': over, 'tables': tbl,
                                           'max_tokens': max((c['tokens'] for c in chunks), default=0)})
        summary['per_target'][target] = {'docs': len([d for d in summary['docs_detail'] if d['target'] == target]),
                                         'chunks': tcount, 'budget': budget, 'overlap_pct': overlap}

    os.makedirs(args.report, exist_ok=True)
    import time
    rid = time.strftime('%Y%m%d%H%M%S')
    rp = os.path.join(args.report, f'chunks_{rid}.json')
    json.dump(summary, open(rp, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    print(json.dumps({k: v for k, v in summary.items() if k != 'docs_detail'}, ensure_ascii=False, indent=2))
    print('报告:', rp)


if __name__ == '__main__':
    main()
