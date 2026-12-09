"""Run the same portfolio instance across selected solvers within one worker."""
from hashlib import sha256
import json
from time import monotonic

from commercial_portfolio import solve_portfolio

SOLVERS = ('highs', 'gurobi', 'mha_pso', 'mha_gwo')
VERIFIED = ('OPTIMAL', 'FEASIBLE_SEARCH')


def compare_solvers(spec, solvers, run=solve_portfolio, clock=monotonic):
    canonical = json.dumps({k:v for k,v in spec.items() if k not in ('solver','time_limit')},
                           ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    input_id = sha256(canonical.encode()).hexdigest()
    results = []
    deadline = clock()+11
    for index, solver in enumerate(solvers):
        start = clock()
        allowance = min(2.5,(deadline-start)/(len(solvers)-index))
        if allowance < .25:
            results.append({'solver':solver,'status':'BATCH_TIME_LIMIT'})
            continue
        try:
            r = run({**spec,'solver':solver,'time_limit':allowance})
        except ValueError as exc:
            results.append({'solver':solver,'status':'UNAVAILABLE',
                            'elapsed_ms':round((clock()-start)*1000),'reason':str(exc)})
            continue
        except Exception:
            results.append({'solver':solver,'status':'RUN_ERROR',
                            'elapsed_ms':round((clock()-start)*1000),'reason':'تعذّر إكمال التشغيل.'})
            continue
        item = {'solver':solver,'status':r['status'],'elapsed_ms':round((clock()-start)*1000)}
        for key in ('termination','spend','selected','net_scenarios','expected_net','donor_loss','search'):
            if key in r:
                item[key]=r[key]
        if r['status'] in VERIFIED:
            values = r['net_scenarios']
            item['score'] = {'base':values['base'],'worst_case':min(values.values()),
                             'expected':r.get('expected_net')}[spec['objective']]
        results.append(item)
    verified = [row for row in results if 'score' in row]
    winner = max(verified,key=lambda row: (row['score'],row['status']=='OPTIMAL'),default=None)
    if winner:
        for row in verified:
            row['delta_vs_best'] = round(row['score']-winner['score'],2)
    return {'status':'OK' if winner else 'NO_PROVEN_PLAN','input_id':input_id,
            'objective_mode':spec['objective'],'period_days':spec['period_days'],
            'budget':spec['budget'],'best_solver':winner['solver'] if winner else None,
            'runs':results}
