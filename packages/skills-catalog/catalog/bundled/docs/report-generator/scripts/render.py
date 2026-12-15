"""Deterministic offline report renderer. Input text is never markup."""
import argparse
import html
import re
from datetime import date
from pathlib import Path
from urllib.parse import urlsplit
from validate import ROOT,load,validate

E=lambda v:html.escape(str(v),quote=True)
STATUS={'observed':'观测事实','supported':'证据支持','hypothesis':'待验证假设','excluded':'已排除因素','risk':'风险'}
# Hosts a Paperclip/OpenWorld HTML preview may open as a link. Keep in sync with
# ui/src/lib/html-preview.ts HTML_PREVIEW_LINK_HOSTS and skills/paperclip/scripts/deliver-report.mjs LINK_HOSTS.
# In-app paths (/PEN/issues/PEN-123[#document-key], PEN-2413) are also linkable: the host opens them for the sandbox.
# Keep in_app_path() in sync with IN_APP_PATH in html-preview.ts / deliver-report.mjs (three places).
# Any other source URL is rendered as plain text so the report stays self-contained and passes report delivery lint.
# IN_APP_LINKS stays False until PEN-2413 is deployed on 3201: the live deliver-report.mjs validateVisual()
# only accepts the two https hosts below, so emitting an in-app href today makes it reject the whole report.
# Flip to True once `node -e "import('…/skills/paperclip/scripts/deliver-report.mjs')"` exports isInAppPath.
IN_APP_LINKS=False
LINK_HOSTS=('growth.nb-internal.com','static.particlenews.com')
def linkable(url):
    p=urlsplit(url)
    return p.scheme=='https' and p.hostname in LINK_HOSTS and p.port is None and not p.username and not p.password
IN_APP_RE=re.compile(r'/PEN/(?:issues|projects|skills)/[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)*(?:#[A-Za-z0-9._~-]+)?')
def in_app_path(path):
    return bool(IN_APP_RE.fullmatch(path)) and not any(seg in('.','..') for seg in path.split('#')[0].split('/'))
def source_link(url):
    if not url:return ''
    if linkable(url):
        return f'<a href="{E(url)}" target="_blank" rel="noopener noreferrer">打开来源</a>'
    return f'<code class="source-url">{E(url)}</code>'
# 「名字 (link)」规则（PEN-1889，Kai 2026-12-13）：正文里的实体名后面跟它的链接。渲染时白名单主机变成可点的
# 「链接↗」，其它主机只显示短地址文字（预览沙箱不放行，完整地址留在 Markdown 正文）。URL 不含空格、引号、括号。
URL_RE=re.compile(r'https?://[^\s<>"\'()（）\[\]]+|(?<![\w/:.~-])'+IN_APP_RE.pattern)
TRAIL='.,;:!?。，；：、'
def linkify(escaped):
    def rep(m):
        tok=m.group(0);suffix=''
        while tok and tok[-1] in TRAIL:suffix=tok[-1]+suffix;tok=tok[:-1]
        raw=html.unescape(tok)
        if raw.startswith('/'):
            if IN_APP_LINKS and in_app_path(raw):return f'<a href="{tok}">{tok}</a>{suffix}'
            return m.group(0)
        if linkable(raw):return f'<a href="{tok}" target="_blank" rel="noopener noreferrer" title="{tok}">链接↗</a>{suffix}'
        p=urlsplit(raw);short=(p.hostname or '')+(p.path if len(p.path)<=24 else p.path[:21]+'…')
        return f'<span class="source-url" title="{tok}">{E(short)}</span>{suffix}'
    return URL_RE.sub(rep,escaped)
# 行内 Markdown 的最小子集（PEN-1889，2026-12-15）。起因：机械转译把带 `**粗体**` / 反引号的
# Markdown 原句塞进 JSON 字段，渲染后这些标记原样显示成字面量（12-14 日报里 259 处粗体、174 对反引号）。
# validate.py 的 S5 已经拦住 HTML 标签、表格分隔符那类渲染器救不了的标记；强调和行内代码救得了，就渲染掉。
# 只认成对、不跨标签、内容非空的标记；在**已转义**的文本上做，所以不可能注入标签。顺序在 linkify 之前：
# URL 里不会出现尖括号，linkify 的 URL_RE 也排除了尖括号，两者互不吞噬。
INLINE=((re.compile(r'(?<!\*)\*\*(?!\s)([^*<>]+?)(?<!\s)\*\*(?!\*)'),r'<strong>\1</strong>'),
        (re.compile(r'`([^`<>]+?)`'),r'<code>\1</code>'))
def inline_md(escaped):
    for pattern,repl in INLINE:escaped=pattern.sub(repl,escaped)
    return escaped
def L(v):return linkify(inline_md(E(v)))
# 原文快照只留开头一段（PEN-1889，2026-12-15）。图解层和 Markdown 正文绑在同一个文档上，
# 附录再内嵌一份完整原文就是同一份内容在同一页出现两遍 —— 12-14 日报里这一块 36.5KB，
# 占整份 HTML 的 32%，是 Kai 说「内容重复」的最大一块。原文的权威副本就在下方 Markdown 正文层，
# 这里只留可辨认的开头，用来确认图解层对应的是哪一版。
SNAPSHOT_CHARS=2000
def snapshot(text):
    if len(text)<=SNAPSHOT_CHARS:return text
    return text[:SNAPSHOT_CHARS]+f'\n\n……（原文共 {len(text)} 字，此处只留开头 {SNAPSHOT_CHARS} 字用于核对版本；完整原文见本文档下方的 Markdown 正文）'
def fmt(v,c):
    if v is None:return '—'
    return f"{v:,.{c.get('precision',2)}f}" if c['type']=='number' else L(v)
def refs(ids):return ' · '.join(f'<a href="#source-{E(i)}">{E(i)}</a>' for i in ids)
def change(value,baseline,direction,warning=.1,critical=.2):
    if value is None or baseline is None or baseline==0:return ('','相对变化不适用')
    r=(value-baseline)/abs(baseline)
    if direction=='neutral':return ('neutral',f'{r:+.1%} · 中性变化')
    adverse=r<0 if direction=='higher_is_better' else r>0
    kind='critical' if adverse and abs(r)>=critical else 'warning' if adverse and abs(r)>=warning else 'good' if not adverse and abs(r)>=warning else ''
    return kind,f'{r:+.1%} · '+('恶化' if adverse else '改善' if r!=0 else '持平')+'（幅度提醒，非显著性）'
def chart(d):
    kind=d.get('chart','table');rows=d['rows'];out=[]
    if kind not in ('line','bar','waterfall'):return ''
    if not rows or not any(r[1] is not None for r in rows):return ''
    if kind=='line':
        vals=[r[1] for r in rows if r[1] is not None];lo=min(0,min(vals));hi=max(vals)
        if hi==lo:hi=lo+1
        times=[date.fromisoformat(r[0]).toordinal() for r in rows];span=max(times)-min(times) or 1
        x=lambda t:70+(t-min(times))*570/span;y=lambda v:235-(v-lo)*190/(hi-lo)
        previous=None
        for t,r in zip(times,rows):
            v=r[1]
            if v is None:previous=None;continue
            if previous and t-previous[0]<=d['interval_days']:
                out.append(f'<line x1="{x(previous[0])}" y1="{y(previous[1])}" x2="{x(t)}" y2="{y(v)}" stroke="#00786e" stroke-width="2"/>')
            out.append(f'<circle cx="{x(t)}" cy="{y(v)}" r="4" fill="#00786e"><title>{E(r[0])}: {E(v)}</title></circle>');previous=(t,v)
        for v in (lo,hi):out.append(f'<text x="4" y="{y(v)}">{v:.4g}</text>')
        out.extend([f'<text x="70" y="265">{E(rows[0][0])}</text>',f'<text x="640" y="265" text-anchor="end">{E(rows[-1][0])}</text>']);height=280
    else:
        values=[];cur=d.get('start',0)
        if kind=='waterfall':values.append(('起点',0,cur,cur))
        for label,v in rows:
            if v is None: values.append((label,None,None,None));continue
            start=cur if kind=='waterfall' else 0;end=start+v
            values.append((label,start,end,v));cur=end if kind=='waterfall' else 0
        if kind=='waterfall':values.append(('终点',0,d['end'],d['end']))
        points=[v for _,a,b,_ in values for v in (a,b) if v is not None];lo=min([0]+points);hi=max([0]+points);span=hi-lo or 1
        x=lambda v:190+390*(v-lo)/span
        for i,(label,a,b,v) in enumerate(values):
            label='—' if label is None else str(label)
            yy=35+i*34;out.append(f'<text x="4" y="{yy+17}">{E(label[:22])}<title>{E(label)}</title></text>')
            if v is None:out.append(f'<text x="600" y="{yy+17}">—</text>');continue
            out.append(f'<rect x="{min(x(a),x(b))}" y="{yy}" width="{abs(x(b)-x(a))}" height="23" fill="{"#00786e" if v>=0 else "#ac2037"}"><title>{E(label)}: {E(v)}</title></rect><text x="600" y="{yy+17}">{v:.5g}</text>')
        height=70+34*len(values);out.append(f'<line x1="{x(0)}" y1="20" x2="{x(0)}" y2="{height-20}" stroke="#627384"/>')
    return f'<div class="chart-wrap"><svg viewBox="0 0 700 {height}" role="img" aria-label="{E(d["title"])}"><title>{E(d["title"])}；单位 {E(d["unit"])}</title>'+''.join(out)+'</svg></div>'

def render(data):
    errors=validate(data)
    if errors:raise ValueError('\n'.join(errors))
    ds={d['id']:d for d in data['datasets']};toc=[];counter=0
    def heading(id,title):toc.append((id,title));return f'<h2>{E(title)}</h2>'
    def dataset(d,core=False):
        nonlocal counter
        counter+=1;tid='table-'+str(counter)
        # 首列固定（sticky）又很宽时会盖住后面几列（Kai 2026-12-14 在 PEN-1572）。首列宽度由 CSS 变量 --col1 定住并允许折行
        # （表格 auto 布局会忽略单元格的 max-width，也会把富余宽度全塞给首列，所以必须定宽），表头第一格再放一个把手：
        # 拖动或方向键改宽度，双击 / Home 复原。无 JS 时把手隐藏（.js-only），默认宽度照样生效。
        grip='<button type="button" class="col-grip js-only" aria-label="调整首列宽度：拖动，或聚焦后按左右方向键；双击或按 Home 恢复默认"></button>'
        head=''
        for i,c in enumerate(d['columns']):
            head+='<th scope="col" class="'+('num' if c['type']=='number' else '')+'">'+E(c['label'])+(grip if i==0 else '')+'</th>'
        table='<div class="table-wrap" id="'+tid+'"><table><caption>'+E(d['title'])+'</caption><thead><tr>'+head+'</tr></thead><tbody>'
        for row in d['rows']:
            table+='<tr>'
            for c,v in zip(d['columns'],row):
                cl='num' if c['type']=='number' else '';note=''
                if 'baseline_column' in c:
                    bi=next(i for i,col in enumerate(d['columns']) if col['key']==c['baseline_column'])
                    color,delta=change(v,row[bi],c['direction'],c.get('warning_threshold',.1),c.get('critical_threshold',.2))
                    cl+=' '+color;note='<br><small>'+E(delta)+'</small>'
                table+='<td class="'+cl+'">'+fmt(v,c)+note+'</td>'
            table+='</tr>'
        table+='</tbody></table></div>'
        viz=chart(d)
        fallback='' if viz or d.get('chart','table')=='table' else '<p class="muted">专用图形未渲染，保留原始数据表。</p>'
        controls=(f'<button class="js-only" data-table="{tid}" aria-controls="{tid}" aria-expanded="true">显示 / 隐藏原始数据</button>' if viz else '')
        if len(d['rows'])>8:controls+=f' <button class="js-only" data-full="{tid}" aria-controls="{tid}" aria-expanded="false">展开完整表格</button>'
        meta=' · '.join(E(d[k]) for k in ('unit','window','baseline_window','timezone'))
        return f'<article class="dataset" data-core="{str(core).lower()}"><h3>{E(d["title"])}</h3><p class="muted">单位 / 窗口 / 基准 / 时区：{meta}</p>{viz}{fallback}{controls}{table}<p class="muted">口径：{E(d["definition"])}；筛选：{E(d["filters"])}<br>限制：{E(d.get("limitations", "未声明"))}<br>来源：{refs(d["source_ids"])}</p></article>'
    def finding(f):return f'<div class="callout {E(f["status"])}"><small>{STATUS[f["status"]]}</small><p>{L(f["text"])}</p>{refs(f["source_ids"])}</div>'
    r=data['report'];body=f'<header><p class="muted">{E(r["id"])} · {E(r["type"])}</p><h1>{E(r["title"])}</h1><p>{E(r["scope"])}</p><p class="muted">{E(r["updated_at"])} · {E(r["owner"])}</p>'+('<p class="callout hypothesis">合成示例数据，仅展示组件与验证流程。</p>' if r['synthetic'] else '')+'</header>'
    body+='<section id="summary" data-mode="story">'+heading('summary','执行摘要')+'<p>'+L(data['summary'])+'</p>'+''.join(finding(f) for f in data['findings'])+'</section>'
    if data['metrics']:
        body+='<section id="metrics">'+heading('metrics','核心指标')+'<div class="cards">'
        def cell(p):
            d=ds[p['dataset_id']];i=next(i for i,c in enumerate(d['columns']) if c['key']==p['column']);return d,d['columns'][i],d['rows'][p['row']][i]
        for m in data['metrics']:
            d,c,v=cell(m['point']);bd,bc,b=cell(m['baseline']) if 'baseline' in m else (None,None,None)
            cl,delta=change(v,b,m['direction'],m.get('warning_threshold',.1),m.get('critical_threshold',.2))
            base=fmt(b,bc) if bc else '—'
            body+=f'<article class="card"><h3>{E(m["label"])}</h3><div class="value">{fmt(v,c)}</div><p>{E(d["unit"])}</p><p class="{cl}">{E(delta)}</p><small>当前窗口：{E(d["window"])}<br>基准值：{base}；窗口：{E(bd["window"] if bd else "无")}<br>口径：{E(d["definition"])}；筛选：{E(d["filters"])}<br>来源：{refs(d["source_ids"])}'+(f'；基准来源：{refs(bd["source_ids"])}' if bd else '')+'</small></article>'
        body+='</div></section>'
    used=set()
    for s in data['sections']:
        sid='section-'+s['id'];body+=f'<section id="{E(sid)}"><details open><summary>'+heading(sid,s['title'])+'</summary><div class="section-body"><p data-mode="story">'+L(s['summary'])+'</p>'
        for b in s['blocks']:
            if b['type']=='dataset':body+=dataset(ds[b['dataset_id']],b.get('core',False));used.add(b['dataset_id'])
            else:body+='<div data-mode="analysis">'+finding(b)+'</div>'
        body+='</div></details></section>'
    if data['actions']:
        body+='<section id="actions" data-mode="story">'+heading('actions','决策与行动')+'<ol>'+''.join(f'<li><strong>{L(a["text"])}</strong><br>负责人：{E(a["owner"])} · 期限：{E(a["due"])}<br>验收：{L(a["acceptance"])}</li>' for a in data['actions'])+'</ol></section>'
    body+='<section id="evidence" data-mode="evidence">'+heading('evidence','证据与附录')
    for d in data['datasets']:
        if d['id'] not in used:body+=dataset(d)
    for s in data['sources']:
        url=source_link(s.get('url'))
        body+=f'<article id="source-{E(s["id"])}"><h3>{E(s["id"])} · {E(s["title"])}</h3><p>{E(s["locator"])} {url}</p><pre>{E(s["excerpt"])}</pre></article>'
    body+='<details><summary>原始 Markdown 摘要</summary><pre>'+E(snapshot(data['original_markdown']))+'</pre></details><details><summary>原文覆盖对照</summary><ul>'+''.join(f'<li>{E(c["locator"])} → {E(c["disposition"])} → {E(c["target"])}</li>' for c in data['coverage'])+'</ul></details></section>'
    if data['history']:body+='<section id="history" data-mode="analysis">'+heading('history','历史记录')+'<details><summary>查看更新历史</summary>'+''.join(f'<p>{E(h["date"])} · {E(h["text"])}</p>' for h in data['history'])+'</details></section>'
    body+='<footer class="muted">Analytics Report Design System 1.1 ·相对变化幅度不代表统计显著性。</footer>'
    values={'LANG':E(r['language']),'TITLE':E(r['title']),'CSS':(ROOT/'themes/professional.css').read_text(),'JS':(ROOT/'templates/report.js').read_text(),'BODY':body,'TOC':''.join(f'<a href="#{E(i)}">{E(t)}</a>' for i,t in toc)}
    return re.sub(r'__(LANG|TITLE|CSS|JS|BODY|TOC)__',lambda m:values[m[1]],(ROOT/'templates/report.html').read_text())

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('input');p.add_argument('-o','--output',required=True);p.add_argument('--force',action='store_true');a=p.parse_args()
    result=render(load(a.input))
    with open(a.output,'w' if a.force else 'x',encoding='utf-8') as f:f.write(result)
    print(a.output)
