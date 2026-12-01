# Independent reference implementation (Python stdlib csv/json) used to verify the Actor's output counts.
import csv, json, sys
def norm(s): return ' '.join(str(s).split()).lower()
def read_csv(p): return list(csv.DictReader(open(p, encoding='utf-8-sig', newline='')))
case = sys.argv[1]; fx = sys.argv[2]
if case == 't1':
    rows = read_csv(f'{fx}/sp500.csv') + read_csv(f'{fx}/nasdaq.csv')
    keys = {norm(r['Symbol']) for r in rows}
    print(json.dumps({'read': len(rows), 'unique': len(keys), 'sp500': len(read_csv(f'{fx}/sp500.csv')), 'nasdaq': len(read_csv(f'{fx}/nasdaq.csv'))}))
elif case == 't2':
    c = json.load(open(f'{fx}/comments.json'))
    run1 = len(c[:300]); run2 = [x for x in c if x['id'] > 300 and x['postId'] >= 80]; run3 = [x for x in c if x['id'] > 300 and x['postId'] < 80]
    print(json.dumps({'total': len(c), 'run1': run1, 'run2': len(run2), 'run3': len(run3), 'run2_ids': [x['id'] for x in run2][:3]}))
elif case == 't3':
    a = read_csv(f'{fx}/airports.csv'); sub = a[:20000]
    allrows = a + sub
    keep = [r for r in allrows if r['iso_country'] in ('US', 'CA', 'GB') and r['type'] != 'closed']
    uniq = {norm(r['ident']) for r in keep}
    print(json.dumps({'read': len(allrows), 'filtered_out': len(allrows) - len(keep), 'unique': len(uniq)}))
