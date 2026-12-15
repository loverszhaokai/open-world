"""Behavioral smoke checks; requires playwright and installed Chromium."""
import argparse,json,os
from pathlib import Path
from playwright.sync_api import sync_playwright

def run(path):
    errors=[];requests=[];checks=[]
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True,args=['--no-sandbox'],executable_path=os.environ.get('REPORT_BROWSER_PATH'))
        for width in (1440,390):
            page=browser.new_page(viewport={'width':width,'height':900})
            page.on('pageerror',lambda e:errors.append(str(e)))
            page.on('request',lambda r:requests.append(r.url) if r.url.startswith(('http:','https:')) else None)
            page.goto(Path(path).resolve().as_uri());page.wait_for_timeout(200)
            assert page.locator('h1').count()==1
            assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'),f'overflow at {width}'
            assert page.evaluate("Array.from(document.querySelectorAll('a[href^=\"#\"]')).every(a=>document.getElementById(a.hash.slice(1)))")
            for mode in ('executive','evidence','analysis'):
                page.select_option('#view',mode)
                assert page.get_attribute('body','data-view')==mode
                if mode=='evidence':
                    assert not page.locator('#summary').is_visible()
                    for table in page.locator('.table-wrap').all():assert table.is_visible()
                    for chart in page.locator('.chart-wrap').all():assert not chart.is_visible()
            page.locator('#collapse').click();assert page.locator('details[open]').count()==0
            page.locator('#expand').click();assert page.locator('details:not([open])').count()==0
            for button in page.locator('[data-table]').all():
                target='#'+button.get_attribute('data-table');button.click();assert not page.locator(target).is_visible();button.click();assert page.locator(target).is_visible()
            for button in page.locator('[data-full]').all():button.click();assert button.get_attribute('aria-expanded')=='true'
            # 固定首列默认宽度既有上限也有下限（列数多的表以前会被挤成一字一行），并且可以手动调整
            # （键盘路径，和拖动共用同一段逻辑）。每张表都量：--col1 是统一的，各表首列宽度应当一致。
            col=lambda:page.evaluate("()=>Math.round(document.querySelector('table th').getBoundingClientRect().width)")
            widths=page.evaluate("()=>[...document.querySelectorAll('table')].map(t=>Math.round(t.querySelector('th').getBoundingClientRect().width))")
            assert widths,'report has no table to measure'
            assert max(widths)<=360,f'first column {max(widths)}px too wide at {width}'
            assert min(widths)>=80,f'first column squeezed to {min(widths)}px at {width}'
            assert len(set(widths))==1,f'first columns disagree at {width}: {widths}'
            base=col()
            page.evaluate("()=>document.querySelector('.col-grip').focus()")
            page.keyboard.press('ArrowLeft');page.wait_for_timeout(60);narrow=col();assert narrow<base,'ArrowLeft did not narrow the first column'
            page.keyboard.press('Shift+ArrowRight');page.wait_for_timeout(60);assert col()>narrow,'Shift+ArrowRight did not widen the first column'
            page.keyboard.press('Home');page.wait_for_timeout(60);assert col()==base,'Home did not restore the default width'
            page.locator('#nav-toggle').click();assert page.locator('#toc').is_visible()==(width==390)
            page.locator('#nav-toggle').click()
            first=page.locator('section[id]').first.get_attribute('id');page.evaluate('(id)=>location.hash=id',first);page.wait_for_timeout(100)
            page.select_option('#view','executive');page.evaluate("window.dispatchEvent(new Event('beforeprint'))");page.emulate_media(media='print')
            for table in page.locator('.table-wrap').all():assert table.is_visible()
            assert page.locator('#evidence').is_visible()
            assert page.locator('details:not([open])').count()==0
            page.emulate_media(media='screen');page.evaluate("window.dispatchEvent(new Event('afterprint'))")
            page.select_option('#view','analysis');page.evaluate("document.documentElement.style.scrollBehavior='auto';scrollTo(0,0)");page.wait_for_timeout(200)
            page.screenshot(path=str(Path(path).with_suffix(f'.{width}.png')),full_page=True)
            checks.append(f'{width}px: modes, tables, navigation, overflow, print passed');page.close()
        page=browser.new_page(java_script_enabled=False,viewport={'width':390,'height':900});page.goto(Path(path).resolve().as_uri())
        assert page.locator('h1').is_visible() and page.locator('#summary').is_visible()
        assert page.locator('.table-wrap').first.is_visible()
        checks.append('no JavaScript: core content and table visible');page.close()
        checks.append(sandbox_check(browser,path));browser.close()
    assert not errors,errors
    assert not requests,requests
    return {'ok':True,'checks':checks,'javascript_errors':errors,'network_requests':requests,'limitations':'Does not establish business truth or cross-browser compatibility.'}

# Mirrors the Paperclip/OpenWorld HTML preview (ui/src/lib/html-preview.ts): a trusted srcdoc wrapper with
# frame-src 'none' holding a sandboxed srcdoc artifact frame. In about:srcdoc, "#id" resolves against the host URL,
# so a plain anchor click becomes a blocked frame navigation unless the report navigates by location.hash.
SANDBOX_CSP="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
def sandbox_host(artifact):
    inner=f'<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="{SANDBOX_CSP}"><meta name="referrer" content="no-referrer"></head><body>{artifact}</body></html>'
    esc=lambda s:s.replace('&','&amp;').replace('"','&quot;').replace('<','&lt;')
    wrapper=f'<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="{SANDBOX_CSP}"><style>html,body{{margin:0;height:100%;overflow:hidden}}iframe{{display:block;width:100%;height:100%;border:0}}</style></head><body><iframe title="Interactive HTML content" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="{esc(inner)}"></iframe></body></html>'
    return f'<!doctype html><html><head><meta charset="utf-8"><title>sandbox host</title></head><body style="margin:0"><iframe title="preview" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="{esc(wrapper)}" style="width:100%;height:800px;border:0"></iframe></body></html>'
def sandbox_check(browser,path):
    host=Path(path).with_suffix('.sandbox-host.html');host.write_text(sandbox_host(Path(path).read_text(encoding='utf-8')),encoding='utf-8')
    page=browser.new_page(viewport={'width':1440,'height':900});page.goto(host.resolve().as_uri())
    artifact=lambda:[f for f in page.frames if f.parent_frame and f.parent_frame.parent_frame]
    for _ in range(50):
        frames=artifact()
        if frames and frames[0].locator('#toc a').count()>0:break
        page.wait_for_timeout(100)
    frame=artifact()[0];assert frame.url=='about:srcdoc',frame.url
    frame.evaluate("document.documentElement.style.scrollBehavior='auto'")  # the theme scrolls smoothly; measure the final position
    links=frame.locator('#toc a');n=links.count();assert n>0
    for i in range(n):
        link=links.nth(i);href=link.get_attribute('href')
        if link.get_attribute('hidden') is not None:continue
        link.click();page.wait_for_timeout(400)
        frames=artifact();assert frames and frames[0].url=='about:srcdoc'+href,(href,frames[0].url if frames else None)
        # target lands near the top edge (scroll-margin-top 90px; sections add their own top padding, measured 180px)
        # unless the page cannot scroll that far (last sections)
        assert frames[0].locator('#toc').count()==1 and frames[0].evaluate("h=>{const t=document.getElementById(decodeURIComponent(h.slice(1)));if(!t)return false;const r=t.getBoundingClientRect();const atEnd=Math.ceil(scrollY+innerHeight)>=document.documentElement.scrollHeight-1;return r.bottom>0&&(r.top<=200||atEnd)}",href),href
    host.unlink();page.close()
    return f'sandboxed srcdoc preview: {n} in-page links stay same-document (no frame navigation)'
if __name__=='__main__':
    a=argparse.ArgumentParser();a.add_argument('html');args=a.parse_args();print(json.dumps(run(args.html),ensure_ascii=False,indent=2))
