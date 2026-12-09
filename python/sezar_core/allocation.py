"""Single-product allocation and independent plan verification."""
import itertools
import math

from . import inventory as or_core
from . import solver as or_solver


FORMULA = 'or-allocation-v3'

MAX_NODES, MAX_LANES = 40, 400

EXHAUSTIVE_LIMIT = 200000

TOLERANCE = 1e-6

def _validate(model):
    missing = []
    donors, dests, lanes = model.get('donors'), model.get('destinations'), model.get('lanes')
    if not isinstance(donors, list) or not donors:
        missing.append('donors')
    if not isinstance(dests, list) or not dests:
        missing.append('destinations')
    if not isinstance(lanes, list) or not lanes:
        missing.append('lanes (كلفة النقل لكل مسار)')
    if missing:
        return {'status': 'BLOCKED', 'missing': missing}
    if len(donors) + len(dests) > MAX_NODES or len(lanes) > MAX_LANES:
        raise or_core.Invalid('النموذج أكبر من الحد المسموح')
    ids = [d.get('id') for d in donors] + [d.get('id') for d in dests]
    if not all(isinstance(i, str) and i for i in ids) or len(set(ids)) != len(ids):
        raise or_core.Invalid('معرّفات المخازن مطلوبة وفريدة')
    n = or_core._num
    donor = {d['id']: int(n(d.get('surplus'), 'surplus', 0)) for d in donors}
    dest = {}
    for d in dests:
        if d.get('penalty') is None:
            return {'status': 'BLOCKED', 'missing': [f'penalty للمخزن {d["id"]} (كلفة الوحدة غير المغطاة)']}
        dest[d['id']] = {'need': int(n(d.get('need'), 'need', 0)),
                         'penalty': n(d['penalty'], 'penalty', 0),
                         'capacity': None if d.get('capacity') is None else int(n(d['capacity'], 'capacity', 0))}
    clean = []
    for lane in lanes:
        a, b = lane.get('from'), lane.get('to')
        if a not in donor or b not in dest:
            raise or_core.Invalid('مسار يشير إلى مخزن غير معرّف')
        if lane.get('unit_cost') is None or lane.get('fixed_cost') is None or not isinstance(lane.get('source'), str) or not lane['source'].strip():
            return {'status': 'BLOCKED', 'missing': [f'unit_cost وfixed_cost وsource للمسار {a}→{b}']}
        cap = min(donor[a], dest[b]['need'])
        if lane.get('max_units') is not None:
            cap = min(cap, int(n(lane['max_units'], 'max_units', 0)))
        clean.append({'from': a, 'to': b, 'unit_cost': n(lane['unit_cost'], 'unit_cost', 0),
                      'fixed_cost': n(lane['fixed_cost'], 'fixed_cost', 0), 'cap': cap,
                      'source': lane['source'].strip()})
    if len({(l['from'], l['to']) for l in clean}) != len(clean):
        raise or_core.Invalid('مسار مكرر')
    return {'status': 'OK', 'donor': donor, 'dest': dest, 'lanes': clean}

def _objective(spec, flow):
    """Independent cost recomputation from a flow vector (verification path)."""
    cost, sent, got = 0.0, {}, {}
    for lane, q in zip(spec['lanes'], flow):
        if q:
            cost += lane['unit_cost'] * q + lane['fixed_cost']
            sent[lane['from']] = sent.get(lane['from'], 0) + q
            got[lane['to']] = got.get(lane['to'], 0) + q
    unmet = {}
    for key, d in spec['dest'].items():
        unmet[key] = d['need'] - got.get(key, 0)
        cost += d['penalty'] * unmet[key]
    return cost, sent, got, unmet

def _feasible(spec, flow):
    cost, sent, got, unmet = _objective(spec, flow)
    ok = all(0 <= q <= lane['cap'] for lane, q in zip(spec['lanes'], flow))
    ok = ok and all(sent.get(k, 0) <= v for k, v in spec['donor'].items())
    ok = ok and all(u >= 0 for u in unmet.values())
    ok = ok and all(d['capacity'] is None or got.get(k, 0) <= d['capacity'] for k, d in spec['dest'].items())
    return ok, cost

def _solve_milp(spec, time_limit):
    lanes, dests = spec['lanes'], spec['dest']
    model = or_solver.Model()
    flows = [model.var(l['unit_cost'], upper=l['cap'], integer=True) for l in lanes]
    trips = [model.var(l['fixed_cost'], upper=1, integer=True) for l in lanes]
    shortage = {key: model.var(d['penalty'], upper=d['need'], integer=True) for key,d in dests.items()}
    departures = {key: [] for key in spec['donor']}
    arrivals = {key: [] for key in dests}
    for q, trip, lane in zip(flows, trips, lanes, strict=True):
        departures[lane['from']].append((q,1))
        arrivals[lane['to']].append((q,1))
        model.row([(q,1),(trip,-lane['cap'])], upper=0)
        model.row([(trip,1),(q,-1)], upper=0)
    for key, capacity in spec['donor'].items():
        model.row(departures[key], upper=capacity)
    for key, d in dests.items():
        model.row([*arrivals[key],(shortage[key],1)], lower=d['need'], upper=d['need'])
        if d['capacity'] is not None:
            model.row(arrivals[key], upper=d['capacity'])
    certificate = model.solve(time_limit, incumbent=[0]*(2*len(lanes))+[d['need'] for d in dests.values()])
    x = certificate.pop('x')
    certificate.pop('timing')
    certificate.pop('runtime_s')  # diagnostic time is measured outside repeatable business JSON
    return certificate, None if x is None else [int(x[q]) for q in flows]

def _exhaustive(spec):
    ranges = [range(l['cap'] + 1) for l in spec['lanes']]
    space = math.prod(len(r) for r in ranges)
    if space > EXHAUSTIVE_LIMIT:
        return None
    best = None
    for flow in itertools.product(*ranges):
        ok, cost = _feasible(spec, flow)
        if ok and (best is None or cost < best - TOLERANCE):
            best = cost
    return best

def solve(model, time_limit=5):
    try:
        time_limit = or_core._num(time_limit, 'time_limit', .1, 15)
        spec = _validate(model)
    except or_core.Invalid as err:
        return {'status': 'INVALID_DATA', 'reason': str(err)}
    if spec['status'] != 'OK':
        return spec
    baseline = sum(d['penalty'] * d['need'] for d in spec['dest'].values())
    certificate, flow = _solve_milp(spec, time_limit)
    status = certificate['solver_status']
    if flow is None:
        return {'status': certificate['status'], 'solver_status': status, 'certificate': certificate}
    ok, cost = _feasible(spec, flow)
    if not ok:
        return {'status': 'VERIFICATION_FAILED', 'solver_status': status}
    proven = certificate['status'] == 'OPTIMAL'
    check = _exhaustive(spec) if proven else None
    if (cost > baseline + TOLERANCE or abs(cost-certificate['objective']) > or_solver.tolerance(cost,certificate['objective'])
            or check is not None and abs(check - cost) > TOLERANCE):
        return {'status': 'VERIFICATION_FAILED', 'solver_status': status}
    moves = [{'from': l['from'], 'to': l['to'], 'units': q, 'unit_cost': l['unit_cost'],
              'fixed_cost': l['fixed_cost'] if q else 0, 'cost_source': l['source']}
             for l, q in zip(spec['lanes'], flow) if q]
    _, _, got, unmet = _objective(spec, flow)
    return {'status': certificate['status'],
            'certificate': certificate,
            'method': 'HiGHS MILP', 'formula': FORMULA, 'moves': moves,
            'total_cost': round(cost, 2), 'do_nothing_cost': round(baseline, 2),
            'saving_vs_do_nothing': round(baseline - cost, 2),
            'units_moved': sum(q for q in flow), 'unmet': unmet,
            'verification': {'feasible': True, 'objective_recomputed': round(cost, 2),
                             'exhaustive_optimum': None if check is None else round(check, 2),
                             'matches_exhaustive': None if check is None else abs(check - cost) <= TOLERANCE}}

def stability(model, factors=(0.8, 1.2), time_limit=5):
    """Does the plan survive a +/-20% error in the shortage penalty?"""
    base = solve(model, time_limit)
    if base.get('status') not in ('OPTIMAL', 'TIME_LIMIT_BEST_FOUND'):
        return base, []
    key = lambda r: sorted((m['from'], m['to'], m['units']) for m in r['moves'])
    rows_ = []
    for f in factors:
        scaled = dict(model, destinations=[dict(d, penalty=d['penalty'] * f) for d in model['destinations']])
        other = solve(scaled, time_limit)
        rows_.append({'penalty_factor': f, 'status': other.get('status'),
                      'same_plan': other.get('status') in ('OPTIMAL', 'TIME_LIMIT_BEST_FOUND')
                      and key(other) == key(base),
                      'units_moved': other.get('units_moved')})
    return base, rows_
