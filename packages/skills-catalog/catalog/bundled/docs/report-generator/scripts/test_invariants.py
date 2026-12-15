import copy,unittest
from validate import load,validate,ROOT
from render import render,change
class Invariants(unittest.TestCase):
 def setUp(self):self.d=load(ROOT/'examples/demo.json')
 def test_valid(self):self.assertEqual(validate(self.d),[])
 def test_reconciliation(self):
  self.d['datasets'][2]['end']=74;self.assertTrue(any('reconcile' in e for e in validate(self.d)))
 def test_missing_not_zero(self):self.assertIn('—',render(self.d));self.assertEqual(self.d['datasets'][3]['rows'][2][1],None)
 def test_zero_baseline(self):self.assertEqual(change(100,0,'higher_is_better')[0],'');self.assertIn('不适用',change(100,0,'higher_is_better')[1])
 def test_direction_boundary(self):
  self.assertEqual(change(120,100,'lower_is_better')[0],'critical');self.assertEqual(change(80,100,'lower_is_better')[0],'good');self.assertEqual(change(90,100,'higher_is_better')[0],'warning');self.assertEqual(change(120,100,'neutral')[0],'neutral')
 def test_reference(self):
  self.d['findings'][0]['source_ids']=['missing'];self.assertTrue(validate(self.d))
 def test_units(self):
  self.d['datasets'][1]['unit']='USD';self.assertTrue(validate(self.d))
 def test_escape(self):
  self.d['summary']='</script><script>alert(1)</script>__JS__';out=render(self.d);self.assertNotIn('<script>alert(1)</script>',out);self.assertIn('&lt;script&gt;',out);self.assertIn('__JS__',out)
 def test_bad_url(self):
  self.d['sources'][0]['url']='javascript:alert(1)';self.assertTrue(validate(self.d))
 def test_dates(self):
  self.d['datasets'][3]['rows'][0][0]='not-a-date';self.assertTrue(validate(self.d))
 def test_duplicate_id(self):
  self.d['sections'][1]['id']=self.d['sections'][0]['id'];self.assertTrue(validate(self.d))
 def test_missing_contribution(self):
  self.d['datasets'][2]['rows'][0][1]=None;self.assertTrue(validate(self.d))
 def test_gap_segments(self):
  from render import chart
  svg=chart(self.d['datasets'][3]);self.assertEqual(svg.count('stroke-width="2"'),1)
 def test_nonfinite(self):
  self.d['datasets'][0]['rows'][0][1]=float('inf');self.assertTrue(validate(self.d))
 def test_table_direction(self):
  out=render(self.d);self.assertIn('class="num critical"',out);self.assertIn('class="num good"',out);self.assertIn('相对变化不适用',out)
 def test_width(self):
  self.d['datasets'][0]['rows'][0].append(3);self.assertTrue(validate(self.d))
 def test_source_link_policy(self):
  self.d['sources'][0]['url']='https://example.com/x?a=1&b=2';out=render(self.d);self.assertNotIn('href="https://example.com',out);self.assertIn('https://example.com/x?a=1&amp;b=2',out)
  self.d['sources'][0]['url']='https://growth.nb-internal.com/labs/adjust';out=render(self.d);self.assertIn('href="https://growth.nb-internal.com/labs/adjust" target="_blank" rel="noopener noreferrer"',out)
  self.d['sources'][0]['url']='https://growth.nb-internal.com:8443/x';out=render(self.d);self.assertNotIn('href="https://growth.nb-internal.com:8443',out)
 def test_entity_links_in_text(self):
  # 「名字 (link)」：白名单主机可点、其它主机只显示短文字；标点和括号不进 URL
  self.d['summary']='Campaign A (https://growth.nb-internal.com/entity/campaign/meta/120212345678901234?days=30&appid=newsbreak)，素材 B (https://static.particlenews.com/nova/assets/1/abc.mp4)。'
  out=render(self.d)
  self.assertIn('href="https://growth.nb-internal.com/entity/campaign/meta/120212345678901234?days=30&amp;appid=newsbreak" target="_blank" rel="noopener noreferrer"',out)
  self.assertIn('>链接↗</a>)，',out)
  self.assertIn('href="https://static.particlenews.com/nova/assets/1/abc.mp4" target="_blank" rel="noopener noreferrer"',out)
  for bad in ('https://static.particlenews.com.evil/x','https://xstatic.particlenews.com/x','http://static.particlenews.com/x','https://static.particlenews.com:8443/x','https://user:pw@static.particlenews.com/x','https://tracker.example/x'):
   self.d['summary']='素材 ('+bad+')';out=render(self.d);self.assertNotIn('href="'+bad,out,bad)
  self.d['summary']='javascript:alert(1) 和 https://growth.nb-internal.com:8443/x 都不该成链接';out=render(self.d)
  self.assertNotIn('href="javascript',out);self.assertNotIn('href="https://growth.nb-internal.com:8443',out)
  self.d['datasets'][0]['rows'][0][0]='Adset Z (https://growth.nb-internal.com/entity/adset/meta/1)';out=render(self.d);self.assertIn('entity/adset/meta/1" target="_blank"',out)
  self.d['summary']='<a href="https://evil.example">x</a>';out=render(self.d);self.assertNotIn('href="https://evil.example"',out)
 def test_in_app_paths_stay_text_until_platform_ships(self):
  # PEN-2413 上线前 IN_APP_LINKS 必须是 False：线上 deliver-report.mjs 的 validateVisual() 只收那两个 https 主机，
  # 渲染出站内 href 会让它拒收整份 HTML（2026-12-15 实测），所以默认只留纯文本，完整链接在 Markdown 正文。
  import render as R
  self.assertFalse(R.IN_APP_LINKS,'flip only after deliver-report.mjs exports isInAppPath')
  self.d['summary']='见 /PEN/issues/PEN-14#document-revenue-analysis。'
  out=render(self.d)
  self.assertNotIn('href="/PEN',out);self.assertIn('/PEN/issues/PEN-14#document-revenue-analysis',out)
 def test_in_app_paths_become_links_when_enabled(self):
  # PEN-2413：平台上线后站内路径可点（宿主代开）；裸 PEN-123、危险形态保持纯文本
  import render as R
  R.IN_APP_LINKS=True
  try:
   self.d['summary']='见 /PEN/issues/PEN-14#document-revenue-analysis，和 /PEN/projects/abc。'
   out=render(self.d)
   self.assertIn('<a href="/PEN/issues/PEN-14#document-revenue-analysis">/PEN/issues/PEN-14#document-revenue-analysis</a>，',out)
   self.assertIn('<a href="/PEN/projects/abc">/PEN/projects/abc</a>。',out)
   self.d['summary']='裸 PEN-123 不转'
   self.assertNotIn('href="/PEN',render(self.d))
   for bad in ('javascript:alert(1)','//evil.com/PEN/issues/PEN-1','/\\evil.com','/PEN/issues/../../admin','/PEN/issues/PEN-1?x=1','/PEN/issues/a%2Fb','/PEN/other/x','http://evil.com/PEN/issues/PEN-1'):
    self.d['summary']='x '+bad+' y';out=render(self.d)
    self.assertNotIn('href="/PEN/issues/..',out,bad);self.assertNotIn('href="//',out,bad);self.assertNotIn('href="javascript',out,bad);self.assertNotIn('href="/PEN/issues/PEN-1?',out,bad);self.assertNotIn('href="/PEN/issues/a%',out,bad);self.assertNotIn('href="/PEN/other',out,bad);self.assertNotIn('href="http://evil',out,bad)
   self.d['summary']='/PEN/issues/PEN-1?x=1';out=render(self.d);self.assertIn('href="/PEN/issues/PEN-1"',out)
  finally:
   R.IN_APP_LINKS=False
 def test_first_column_width_is_capped_and_resizable(self):
  # 首列固定又过宽会盖住后面几列，列数一多又会被挤成一字一行：--col1 同时当下限和上限（表格 auto 布局把
  # 富余宽度分给首列、列挤不下时又收缩首列，所以 width/min-width/max-width 三个都要写），表头第一格有把手可拖。
  out=render(self.d)
  self.assertIn('--col1:',out);self.assertIn('width:var(--col1);min-width:var(--col1);max-width:var(--col1);white-space:normal',out)
  self.assertIn('@media print',out);self.assertIn('th:first-child,td:first-child{width:auto;min-width:0;max-width:none}',out)
  import re
  self.assertEqual(out.count('class="col-grip js-only"'),len(re.findall(r'<table>',out)))
  for head in re.findall(r'<thead><tr>(.*?)</tr></thead>',out):
   self.assertIn('col-grip',head.split('</th>')[0]);self.assertNotIn('col-grip','</th>'.join(head.split('</th>')[1:]))
  self.assertIn("table.style.setProperty('--col1'",out);self.assertIn("table.style.removeProperty('--col1')",out)
 # --- 反机械转译门禁（PEN-1889，2026-12-15）。门禁只能验「谁渲的」，验不出「有没有提炼」，
 # 于是出现过完全合规但整页 0 张指标卡、summary 就是 Markdown 标题行的空壳图解层。
 def test_summary_must_be_a_conclusion(self):
  for bad in ('# 1214 OpenWorld 日报', self.d['report']['title'], '略'):
   d=copy.deepcopy(self.d);d['summary']=bad
   self.assertTrue([e for e in validate(d) if e.startswith('summary:')],bad)
  d=copy.deepcopy(self.d);d['summary']='分享拉新日均 1,740 人，较基准 2,269 人下降 23.3%，主因每次分享带来的新用户减少。'
  self.assertEqual(validate(d),[])
 def test_findings_reject_boilerplate(self):
  for bad in ('清单与处理结果以 Markdown 正文为准','详见正文','以正文为准'):
   d=copy.deepcopy(self.d);d['findings'][0]['text']=bad
   self.assertTrue([e for e in validate(d) if e.startswith('findings[0]:')],bad)
 def test_section_titles_reject_shorthand(self):
  # md2report 那类脚本把 Markdown 的 H2 原样抄成章节名，于是出现「开头」「计数头」这种内部速记。
  for bad in ('开头','计数头','正文','摘要'):
   d=copy.deepcopy(self.d);d['sections'][0]['title']=bad
   self.assertTrue([e for e in validate(d) if 'title' in e and '速记' in e],bad)
  d=copy.deepcopy(self.d);d['sections'][1]['title']=d['sections'][0]['title']
  self.assertTrue([e for e in validate(d) if '同名' in e])
  d=copy.deepcopy(self.d);d['sections'][0]['title']=d['report']['title']
  self.assertTrue([e for e in validate(d) if '和报告标题同名' in e])
 def test_section_summary_not_repeated_by_its_own_block(self):
  # 默认「完整分析」视图里章节摘要和它下面的 block 同屏并列，内容一样就是同一句显示两遍。
  d=copy.deepcopy(self.d)
  blk=next(b for s in d['sections'] for b in s['blocks'] if b['type']=='text')
  sec=next(s for s in d['sections'] if blk in s['blocks'])
  sec['summary']=blk['text']
  self.assertTrue([e for e in validate(d) if '显示两遍' in e])
  sec['summary']='**'+blk['text']+'**'  # 加了强调标记也还是同一句
  self.assertTrue([e for e in validate(d) if '显示两遍' in e])
 def test_display_fields_reject_raw_markup(self):
  for bad in ('<span style="color:#c0392b">取数不全</span>','a<br>b','|---|---|','见 [正文](https://x.test/a)','![](https://x.test/a.png)'):
   d=copy.deepcopy(self.d);d['summary']='结论：'+bad+' 共 12 项合计 34 万。'
   self.assertTrue([e for e in validate(d) if e.startswith('summary:')],bad)
 def test_empty_metrics_rejected_when_body_is_full_of_numbers(self):
  d=copy.deepcopy(self.d);d['metrics']=[]
  self.assertTrue([e for e in validate(d) if e.startswith('metrics:')])
  d['original_markdown']='一段没有数字的说明文字。'
  self.assertFalse([e for e in validate(d) if e.startswith('metrics:')],'无数可报的文档仍然允许空 metrics')
 def test_inline_markdown_is_rendered_not_printed(self):
  # 带 Markdown 强调的原句被塞进 JSON 字段时，渲染后不该显示成字面量。
  d=copy.deepcopy(self.d);d['summary']='净减 **11 件**，口径见 `offset` 参数，星号 2 * 3 不动。'
  out=render(d)
  self.assertIn('<strong>11 件</strong>',out);self.assertIn('<code>offset</code>',out)
  self.assertNotIn('**11 件**',out);self.assertIn('2 * 3',out)
  d['summary']='</b>**<script>alert(1)</script>**'
  out=render(d);self.assertNotIn('<script>alert(1)',out);self.assertIn('&lt;script&gt;',out)
 def test_original_markdown_is_not_dumped_twice(self):
  # 图解层和 Markdown 正文绑在同一个文档上，附录再内嵌完整原文就是同一份内容在同一页出现两遍。
  from render import SNAPSHOT_CHARS
  d=copy.deepcopy(self.d);d['original_markdown']='原文开头。'+('长'*20000)
  out=render(d)
  self.assertNotIn('长'*2500,out)
  self.assertIn('完整原文见本文档下方的 Markdown 正文',out)
  self.assertLess(out.count('长'),SNAPSHOT_CHARS+50)
 def test_in_page_links_stay_same_document(self):
  out=render(self.d);self.assertIn('a[href^="#"]',out);self.assertIn('location.hash=hash',out)
  import re;self.assertFalse([h for h in re.findall(r'href="([^"]*)"',out) if not h.startswith('#')],'rendered demo must contain only in-page links')
if __name__=='__main__':unittest.main()
