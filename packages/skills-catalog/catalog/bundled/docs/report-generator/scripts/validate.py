"""Validate structure, references, numeric cells and additive attribution. No network."""
import argparse
import json
import math
import re
from datetime import date
from pathlib import Path
from jsonschema import Draft202012Validator, FormatChecker

ROOT = Path(__file__).resolve().parents[1]

def load(path):
    return json.loads(Path(path).read_text(encoding='utf-8'), parse_constant=lambda x: (_ for _ in ()).throw(ValueError('Non-finite JSON: '+x)))

# 反机械转译门禁（PEN-1889，2026-12-15）。起因：有人写脚本把 Markdown 逐节搬进 report.json
# （metrics 写死 []、findings 写死一句套话、每个 H2 变一节、章节摘要和它下面第一个 block 同一句话），
# 页面完全合规、也确实是本渲染器渲的，但 Kai 打开看到的是空壳。门禁只验「谁渲的」验不出这个，
# 所以把「有没有提炼」变成可判定的条件。CEO / COO / CSO 三份评审（PEN-2428/2429/2430）逐条核过。
BOILERPLATE = ('以 markdown 正文为准', '以正文为准', '详见正文', '见正文', '内容见下方', '清单与处理结果以',
               '见下方完整报告', '详见下文', '如下所示', '略')
# 章节内部速记：Markdown 的 H2 直接抄过来就会出现这种名字，读者看不懂。
SHORTHAND = ('开头', '计数头', '正文', '正文内容', '摘要', '内容', '前言', '头部', '尾部', '其他', '其它',
             '未命名', '章节', '表格', '附录', '小结', '说明')
# 这些标记渲染后原样显示成字面量，不会变成格式。Markdown 标记写在 Markdown 正文层，JSON 字段写纯文本。
MARKUP = (('<span', '原始 HTML 标签'), ('<div', '原始 HTML 标签'), ('<br', '原始 HTML 标签'),
          ('<p>', '原始 HTML 标签'), ('|---', 'Markdown 表格分隔符'), ('](http', 'Markdown 链接语法'),
          ('](/PEN', 'Markdown 链接语法'), ('![', 'Markdown 图片语法'))
# 只排除拉丁字母 / 数字 / 点号的邻接，不用 \w：Python 的 \w 认中日韩文字，
# 「基准100，当前75」里的数就一个都数不到（中文正文几乎不留空格）。
NUM_RE = re.compile(r'(?<![\dA-Za-z.])\d[\d,]*(?:\.\d+)?(?![\dA-Za-z.])')

def norm(s):
    """比较两段话是不是同一句：去掉空白、Markdown 强调标记和末尾标点。"""
    s = re.sub(r'[\s`*_~]+', '', str(s))
    return s.rstrip('。.，,；;：:')

def substance(data):
    """提炼度检查。每条都是确定性的、能指出具体该改哪个字段。"""
    out = []
    title = str(data['report'].get('title', ''))
    summary = str(data['summary']).strip()

    # S1 summary 必须是一句结论，不能是 Markdown 的标题行、不能就是报告标题。
    if summary.startswith('#'):
        out.append('summary: 是 Markdown 标题行（以 # 开头），要写一句话结论：先结果、再原因，带数字和单位')
    elif norm(summary) == norm(title):
        out.append('summary: 和报告标题是同一句话，没有信息；要写一句话结论而不是重复标题')
    elif len(summary) < 12:
        out.append(f'summary: 只有 {len(summary)} 个字，写不出「是什么 / 为什么 / 要我干嘛」')

    # S2 findings 不能是套话。首页 3–5 条真发现是 30 秒判据的全部内容。
    for i, f in enumerate(data['findings']):
        t = str(f.get('text', ''))
        low = norm(t).lower()
        hit = next((b for b in BOILERPLATE if norm(b).lower() in low), None)
        if hit:
            out.append(f'findings[{i}]: 「{hit}」是套话不是发现；写当期真实判断（是什么变了、变了多少、所以要怎样）')
        elif len(t.strip()) < 10:
            out.append(f'findings[{i}]: 只有 {len(t.strip())} 个字，不构成一条发现')
    if not data['findings']:
        out.append('findings: 一条都没有；首页要 3–5 条当期真发现')

    # S3 章节标题不能是从 H2 抄来的内部速记，也不能和报告标题/彼此重名。
    seen = {}
    for s in data['sections']:
        st = str(s['title']).strip()
        if st.startswith('#'):
            out.append(f'sections[{s["id"]}].title: 是 Markdown 标题行，去掉 # 并写成读者看得懂的标题')
        if norm(st) in [norm(x) for x in SHORTHAND]:
            out.append(f'sections[{s["id"]}].title: 「{st}」是内部速记，读者看不懂它在讲什么；写成一句能读的标题')
        if norm(st) == norm(title):
            out.append(f'sections[{s["id"]}].title: 和报告标题同名；章节标题要说明这一节讲什么')
        if norm(st) in seen:
            out.append(f'sections[{s["id"]}].title: 和 sections[{seen[norm(st)]}] 同名，同一份报告里重复出现')
        seen.setdefault(norm(st), s['id'])

        # S4 章节摘要不能被它自己下面的 block 原样重说一遍。
        # 默认「完整分析」视图里两者同屏并列，一样的话就是同一句显示两遍。
        ss = norm(s['summary'])
        if len(ss) >= 8:
            for j, b in enumerate(s['blocks']):
                if b['type'] == 'text' and norm(b['text']).startswith(ss):
                    out.append(f'sections[{s["id"]}]: summary 和 blocks[{j}] 是同一句话，页面上会并列显示两遍；'
                               'summary 写本节结论，block 写展开的证据')
                    break

    # S5 显示用字段里不许有 Markdown / HTML 标记：渲染后原样显示成字面量。
    fields = [('summary', summary)] + \
             [(f'findings[{i}].text', str(f.get('text', ''))) for i, f in enumerate(data['findings'])] + \
             [(f'actions[{i}].{k}', str(a.get(k, ''))) for i, a in enumerate(data['actions']) for k in ('text', 'acceptance')]
    for s in data['sections']:
        fields.append((f'sections[{s["id"]}].title', str(s['title'])))
        fields.append((f'sections[{s["id"]}].summary', str(s['summary'])))
        fields += [(f'sections[{s["id"]}].blocks[{j}].text', str(b['text']))
                   for j, b in enumerate(s['blocks']) if b['type'] == 'text']
    for where, text in fields:
        for marker, label in MARKUP:
            if marker.lower() in text.lower():
                out.append(f'{where}: 含 {label} `{marker}`，会原样显示成字面量；'
                           'JSON 字段写纯文本，格式交给渲染器，Markdown 标记留在 Markdown 正文层')
                break

    # S6 正文里一堆数、指标卡一张没有 = 读者第一屏看不到任何数。
    digits = len(NUM_RE.findall(data['original_markdown']))
    if not data['metrics'] and digits >= 12:
        out.append(f'metrics: 一张指标卡都没有，而原文里有 {digits} 个数；'
                   '挑 3–5 个读者最该先看到的数做成指标卡（绑 datasets 的行列，见 examples/daily-queue.json）。'
                   '空 metrics 只允许出现在正文确实没有数的文档里，没有别的豁免口')

    return out

def validate(data):
    def finite(x):
        if isinstance(x,float): return math.isfinite(x)
        if isinstance(x,dict): return all(finite(v) for v in x.values())
        if isinstance(x,list): return all(finite(v) for v in x)
        return True
    if not finite(data): return ['non-finite number']
    schema = load(ROOT/'schemas/report.schema.json')
    errors = [f'{list(e.absolute_path)}: {e.message}' for e in Draft202012Validator(schema, format_checker=FormatChecker()).iter_errors(data)]
    if errors:
        return errors
    def check(ok, msg):
        if not ok: errors.append(msg)
    def unique(items, label):
        ids=[x['id'] for x in items]
        check(len(set(ids))==len(ids), f'duplicate {label} id')
    for k in ('sources','datasets','sections','metrics'): unique(data[k],k)
    sources={s['id'] for s in data['sources']}
    datasets={d['id']:d for d in data['datasets']}
    def links(ids, where):
        check(set(ids)<=sources, f'{where}: unknown source')
    for f in data['findings']: links(f['source_ids'],'finding')
    for d in data['datasets']:
        links(d['source_ids'],d['id'])
        cols=d['columns']; keys=[c['key'] for c in cols]
        check(len(keys)>0 and len(keys)==len(set(keys)),d['id']+': empty/duplicate columns')
        for c in cols:
            if 'baseline_column' in c:
                base=next((b for b in cols if b['key']==c['baseline_column']),None)
                check(c['type']=='number' and base is not None and base['type']=='number' and 'direction' in c,d['id']+': invalid conditional formatting')
                check(c.get('warning_threshold',.1)<=c.get('critical_threshold',.2),d['id']+': threshold order')
        for row in d['rows']:
            check(len(row)==len(cols),d['id']+': row width')
            for c,v in zip(cols,row):
                if v is None: continue
                if c['type']=='number': check(isinstance(v,(int,float)) and not isinstance(v,bool) and math.isfinite(v),d['id']+': expected finite number')
                else:
                    check(isinstance(v,str),d['id']+': expected text/date')
                    if c['type']=='date':
                        try: date.fromisoformat(v)
                        except (ValueError,TypeError): check(False,d['id']+': invalid ISO date')
        chart=d.get('chart','table')
        if chart in ('line','bar','waterfall'):
            check(len(cols)==2 and cols[0]['type'] in ('text','date') and cols[1]['type']=='number',d['id']+': chart requires label/date + number columns')
        if chart=='line':
            check(len(cols)>0 and cols[0]['type']=='date' and 'interval_days' in d,d['id']+': trend requires dates and interval_days')
            dates=[r[0] for r in d['rows'] if r]
            check(all(isinstance(v,str) for v in dates) and dates==sorted(dates,key=str) and len(dates)==len(set(dates)),d['id']+': unordered/missing/duplicate time')
        if chart=='waterfall':
            check('start' in d and 'end' in d,d['id']+': missing waterfall endpoints')
            vals=[r[1] for r in d['rows'] if len(r)==2]
            valid=len(vals)==len(d['rows']) and all(isinstance(v,(float,int)) and math.isfinite(v) for v in vals)
            check(valid,d['id']+': incomplete contribution')
            if valid and 'start' in d and 'end' in d:
                tolerance=d.get('tolerance',1e-8)
                check(abs(d['start']+sum(vals)-d['end'])<=tolerance,d['id']+': contributions do not reconcile')
    def point(p):
        d=datasets.get(p['dataset_id'])
        if d is None: check(False,'unknown metric dataset'); return None
        cs={c['key']:i for i,c in enumerate(d['columns'])}
        if p['column'] not in cs or p['row']>=len(d['rows']): check(False,'metric cell missing'); return None
        i=cs[p['column']]
        check(d['columns'][i]['type']=='number','metric must reference numeric column')
        return d
    for m in data['metrics']:
        d=point(m['point'])
        if 'baseline' in m:
            b=point(m['baseline'])
            if d and b:
                check(all(d[k]==b[k] for k in ('unit','definition','filters','timezone')),'incomparable metric baseline')
        check(m.get('warning_threshold',.1)<=m.get('critical_threshold',.2),'threshold order')
    for sec in data['sections']:
        for b in sec['blocks']:
            if b['type']=='dataset': check(b['dataset_id'] in datasets,'unknown block dataset')
            else: links(b['source_ids'],sec['id'])
    check(bool(data['coverage']),'source coverage required')
    errors.extend(substance(data))
    return errors

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('input');a=p.parse_args()
    try: errors=validate(load(a.input))
    except (ValueError,OSError) as e: errors=[str(e)]
    print(json.dumps({'ok':not errors,'errors':errors,'scope':'structure/references/calculation; source truth requires review'},ensure_ascii=False,indent=2))
    raise SystemExit(1 if errors else 0)
