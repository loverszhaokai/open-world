"""Validate structure, references, numeric cells and additive attribution. No network."""
import argparse
import json
import math
from datetime import date
from pathlib import Path
from jsonschema import Draft202012Validator, FormatChecker

ROOT = Path(__file__).resolve().parents[1]

def load(path):
    return json.loads(Path(path).read_text(encoding='utf-8'), parse_constant=lambda x: (_ for _ in ()).throw(ValueError('Non-finite JSON: '+x)))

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
    return errors

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('input');a=p.parse_args()
    try: errors=validate(load(a.input))
    except (ValueError,OSError) as e: errors=[str(e)]
    print(json.dumps({'ok':not errors,'errors':errors,'scope':'structure/references/calculation; source truth requires review'},ensure_ascii=False,indent=2))
    raise SystemExit(1 if errors else 0)
