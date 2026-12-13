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
  # 「名字 (link)」：允许清单内主机可点、其它主机只显示短文字；标点和括号不进 URL
  self.d['summary']='Campaign A (https://growth.nb-internal.com/entity/campaign/meta/120212345678901234?days=30)，素材 B (https://cdn.example.com/assets/1/abc.mp4)。'
  out=render(self.d)
  self.assertIn('href="https://growth.nb-internal.com/entity/campaign/meta/120212345678901234?days=30" target="_blank" rel="noopener noreferrer"',out)
  self.assertIn('>链接↗</a>)，',out)
  self.assertNotIn('href="https://cdn.example.com',out);self.assertIn('cdn.example.com/assets/1/abc.mp4</span>)。',out)
  self.d['summary']='javascript:alert(1) 和 https://growth.nb-internal.com:8443/x 都不该成链接';out=render(self.d)
  self.assertNotIn('href="javascript',out);self.assertNotIn('href="https://growth.nb-internal.com:8443',out)
  self.d['datasets'][0]['rows'][0][0]='Adset Z (https://growth.nb-internal.com/entity/adset/meta/1)';out=render(self.d);self.assertIn('entity/adset/meta/1" target="_blank"',out)
  self.d['summary']='<a href="https://evil.example">x</a>';out=render(self.d);self.assertNotIn('href="https://evil.example"',out)
 def test_in_page_links_stay_same_document(self):
  out=render(self.d);self.assertIn('a[href^="#"]',out);self.assertIn('location.hash=hash',out)
  import re;self.assertFalse([h for h in re.findall(r'href="([^"]*)"',out) if not h.startswith('#')],'rendered demo must contain only in-page links')
if __name__=='__main__':unittest.main()
