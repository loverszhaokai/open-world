document.documentElement.classList.add('js');
const all=(s)=>Array.from(document.querySelectorAll(s));
const view=document.querySelector('#view');
const nav=document.querySelector('#toc');nav.replaceChildren();all('main h2,main h3').forEach((h,i)=>{const a=document.createElement('a');if(h.tagName==='H3'){h.id='heading-'+i;a.className='subheading';}a.href='#'+(h.id||h.closest('section').id);a.textContent=h.textContent;nav.append(a);});
const details=()=>all('details');
function syncNav(){all('#toc a').forEach(a=>{const target=document.querySelector(a.hash);a.hidden=!target||target.getClientRects().length===0;});}
view.addEventListener('change',()=>{document.body.dataset.view=view.value;if(view.value==='evidence')details().forEach(d=>d.open=true);syncNav();});
function openTarget(){if(!location.hash)return;const t=document.getElementById(decodeURIComponent(location.hash.slice(1)));if(!t)return;document.body.dataset.view='analysis';view.value='analysis';let p=t;while(p){if(p.tagName==='DETAILS')p.open=true;p=p.parentElement;}syncNav();t.scrollIntoView();}
window.addEventListener('hashchange',openTarget);openTarget();
// In-page links: inside a sandboxed srcdoc preview (Paperclip attachment / document visual), "#id" resolves against the
// host page URL, so the default action is a cross-document navigation that the host CSP (frame-src 'none') blocks.
// Setting location.hash stays a same-document fragment navigation in every context (file://, http(s), about:srcdoc).
document.addEventListener('click',e=>{const a=e.target.closest&&e.target.closest('a[href^="#"]');if(!a||e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;e.preventDefault();const hash=a.getAttribute('href');if(hash==='#'){scrollTo(0,0);return;}if(location.hash===hash)openTarget();else location.hash=hash;},true);
document.querySelector('#expand').onclick=()=>{details().forEach(d=>d.open=true);syncNav();};
document.querySelector('#collapse').onclick=()=>{details().forEach(d=>d.open=false);syncNav();};
const navButton=document.querySelector('#nav-toggle');
navButton.onclick=()=>{if(matchMedia('(max-width:900px)').matches){document.body.classList.toggle('nav-open');navButton.setAttribute('aria-expanded',document.body.classList.contains('nav-open'));}else{document.body.classList.toggle('no-nav');navButton.setAttribute('aria-expanded',!document.body.classList.contains('no-nav'));}};
function resize(){navButton.setAttribute('aria-expanded',matchMedia('(max-width:900px)').matches?document.body.classList.contains('nav-open'):!document.body.classList.contains('no-nav'));}window.addEventListener('resize',resize);resize();
document.addEventListener('keydown',e=>{if(e.key==='Escape'){document.body.classList.remove('nav-open');resize();}});
all('[data-table]').forEach(b=>b.onclick=()=>{const box=document.getElementById(b.dataset.table);box.hidden=!box.hidden;b.setAttribute('aria-expanded',!box.hidden);});
// 首列宽度可手动调整：拖把手、方向键（Shift 加大步长），双击或 Home 复原默认（CSS 变量 --col1）。
all('.col-grip').forEach(grip=>{
 const table=grip.closest('table'),cell=grip.closest('th'),wrap=grip.closest('.table-wrap');
 const width=()=>cell.getBoundingClientRect().width;
 const set=px=>{const max=Math.max(80,wrap.clientWidth-80);table.style.setProperty('--col1',Math.round(Math.min(Math.max(px,80),max))+'px');};
 const reset=()=>table.style.removeProperty('--col1');
 let startX=0,startWidth=0;
 grip.addEventListener('pointerdown',e=>{if(e.button)return;e.preventDefault();grip.setPointerCapture(e.pointerId);grip.dataset.dragging='';startX=e.clientX;startWidth=width();});
 grip.addEventListener('pointermove',e=>{if(!('dragging' in grip.dataset))return;set(startWidth+e.clientX-startX);});
 const stop=e=>{if(grip.hasPointerCapture(e.pointerId))grip.releasePointerCapture(e.pointerId);delete grip.dataset.dragging;};
 grip.addEventListener('pointerup',stop);grip.addEventListener('pointercancel',stop);
 grip.addEventListener('dblclick',reset);
 grip.addEventListener('keydown',e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();set(width()+(e.key==='ArrowRight'?1:-1)*(e.shiftKey?48:16));}else if(e.key==='Home'||e.key==='Escape'){e.preventDefault();reset();}});
 grip.addEventListener('click',e=>e.preventDefault());
});
all('[data-full]').forEach(b=>b.onclick=()=>{const box=document.getElementById(b.dataset.full);box.classList.toggle('expanded');b.setAttribute('aria-expanded',box.classList.contains('expanded'));b.textContent=box.classList.contains('expanded')?'限制表格高度':'展开完整表格';});
const observer=new IntersectionObserver(entries=>{for(const e of entries)if(e.isIntersecting){all('#toc a').forEach(a=>{const current=a.hash==='#'+e.target.id;a.classList.toggle('active',current);if(current){a.setAttribute('aria-current','location');const n=a.closest('nav');if(a.offsetTop<n.scrollTop||a.offsetTop+a.offsetHeight>n.scrollTop+n.clientHeight)n.scrollTop=a.offsetTop;}else a.removeAttribute('aria-current');});}}, {rootMargin:'-10% 0px -65% 0px'});all('section[id]').forEach(s=>observer.observe(s));
function progress(){const max=document.documentElement.scrollHeight-innerHeight;document.querySelector('.progress').style.width=(max>0?100*scrollY/max:100)+'%';}window.addEventListener('scroll',progress,{passive:true});progress();
let before=[];window.addEventListener('beforeprint',()=>{before=details().map(d=>d.open);details().forEach(d=>d.open=true);});window.addEventListener('afterprint',()=>details().forEach((d,i)=>d.open=before[i]));document.querySelector('#print').onclick=()=>window.print();syncNav();
