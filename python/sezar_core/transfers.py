"""Multiple products sharing a route and receiving capacity."""
from collections import defaultdict
from time import perf_counter
import math

from . import solver as or_solver


FORMULA = 'or-transfers-multi-v1'

MAX_PRODUCTS = 600

MAX_ROUTES = 100

MAX_UNITS = 10**8

def replay(donors, needs, dock, lanes, plan, economics=None):
    """Rebuild trips, shared physical consumption, and economics from units."""
    sent, received, receiving = defaultdict(int), defaultdict(int), defaultdict(int)
    trips = []
    cost = 0.
    for lane, products in zip(lanes, plan, strict=True):
        physical = 0
        for sku, qty in sorted(products.items()):
            d, r = (lane['from'],sku), (lane['to'],sku)
            if (type(qty) is not int or qty <= 0 or sku not in lane['weights']
                    or sku not in lane['unit_costs'] or d not in donors or r not in needs):
                return None
            sent[d] += qty
            received[r] += qty
            physical += qty * lane['weights'][sku]
            cost += qty * lane['unit_costs'][sku]
        if physical > lane['capacity']:
            return None
        if physical:
            receiving[lane['to']] += physical
            trips.append({'from':lane['from'], 'to':lane['to'], 'capacity_used':physical,
                          'fixed_cost':lane['fixed'], 'source':lane['source'], 'eta_days':lane['eta_days']})
            cost += lane['fixed']
    if any(sent[k] > v for k,v in donors.items()) or any(receiving[k] > v for k,v in dock.items()):
        return None
    unmet = {k:qty-received[k] for k,(qty,_) in needs.items()}
    if any(q < 0 for q in unmet.values()):
        return None
    cost += math.fsum(max(0, sent[key] - safe) * margin
                      for key, (safe, margin) in (economics or {}).items())
    return cost + math.fsum(q*needs[k][1] for k,q in unmet.items()), unmet, dict(receiving), trips

def build(donors, needs, dock, lanes, economics=None, loss_vars=None):
    m = or_solver.Model()
    outgoing, incoming, receiving = defaultdict(list), defaultdict(list), defaultdict(list)
    active = []
    trips = []
    shortages = {}
    for lane in lanes:
        a,b = lane['from'],lane['to']
        physical, flows = [], {}
        for sku, cost in sorted(lane['unit_costs'].items()):
            weight = lane['weights'][sku]
            cap = min(donors.get((a,sku),0), needs.get((b,sku),(0,0))[0],
                      lane['capacity']//weight, dock[b]//weight)
            if cap <= 0:
                continue
            q = m.var(cost, upper=cap, integer=True)
            flows[sku] = q
            physical.append((q,weight))
            receiving[b].append((q,weight))
            outgoing[(a,sku)].append((q,1))
            incoming[(b,sku)].append((q,1))
        trip = None
        if flows:
            trip = m.var(lane['fixed'], upper=1, integer=True)
            m.row([*physical,(trip,-lane['capacity'])], upper=0)
            m.row([(trip,1),*((q,-1) for q in flows.values())], upper=0)
        active.append(flows)
        trips.append(trip)
    for key, amount in donors.items():
        if outgoing[key]:
            m.row(outgoing[key], upper=amount)
    for key, amount in dock.items():
        if receiving[key]:
            m.row(receiving[key], upper=amount)
    if loss_vars is None:
        loss_vars = {}
    for key, (safe, margin) in (economics or {}).items():
        if margin > 0 and outgoing[key] and donors[key] > safe:
            lost = m.var(margin, upper=donors[key]-safe, integer=True)
            m.row([*outgoing[key], (lost,-1)], upper=safe)
            loss_vars[key] = lost
    incumbent = [0]*m.dimensions()['variables']
    for key,(amount,penalty) in needs.items():
        short = m.var(penalty, upper=amount, integer=True)
        shortages[key]=short
        m.row([*incoming[key],(short,1)], lower=amount, upper=amount)
        incumbent.append(amount)
    return m,active,trips,shortages,incumbent

def optimize(donors, needs, dock, lanes, time_limit=5., *, timing=None,search=None,checkpoint=None,economics=None,backend="highs"):
    start=perf_counter()
    measured={} if timing is None else timing
    measured.update(build_s=0.,matrix_s=0.,solve_s=0.,verify_s=0.)
    donors,needs,dock=dict(sorted(donors.items())),dict(sorted(needs.items())),dict(sorted(dock.items()))
    lanes=sorted(lanes,key=lambda l:(l['from'],l['to']))
    if not needs:
        return {'status':'NO_TRANSFER_NEEDED','moves':[],'total_cost':0}
    loss_vars = {}
    m,active,trips,shortages,incumbent=build(donors,needs,dock,lanes,economics,loss_vars)
    measured['build_s']=perf_counter()-start

    def decode(x):
        return [{sku:int(x[i]) for sku,i in f.items() if x[i]>=1} for f in active]

    def verify(plan,cert):
        started=perf_counter()
        checked=replay(donors,needs,dock,lanes,plan,economics)
        measured['verify_s']+=perf_counter()-started
        if checked is None or not math.isclose(checked[0],cert['objective'],rel_tol=0,
                            abs_tol=or_solver.tolerance(checked[0],cert['objective'])):
            return {'status':'VERIFICATION_FAILED','certificate':{**cert,'status':'VERIFICATION_FAILED'}}
        result = present(needs,lanes,plan,checked,cert)
        if economics:
            sent = defaultdict(int)
            for lane, contents in zip(lanes, plan, strict=True):
                for sku, units in contents.items():
                    sent[(lane['from'],sku)] += units
            result['donor_impact'] = []
            for (warehouse,product), (safe,margin) in sorted(economics.items()):
                transferred = sent[(warehouse,product)]
                lost = max(0,transferred-safe)
                result['donor_impact'].append({
                    'warehouse':warehouse, 'product':product, 'transferred':transferred,
                    'safe_units':safe, 'lost_units':lost, 'margin_per_unit':margin,
                    'lost_contribution':round(lost*margin,2),
                })
            result['donor_lost_contribution'] = round(math.fsum(
                row['lost_contribution'] for row in result['donor_impact']),2)
        return result

    if search is not None:
        from . import guided as or_search
        return or_search.optimize(m,active,trips,shortages,incumbent,donors,needs,dock,lanes,
                                  search,verify,checkpoint,measured,decode,economics,loss_vars)
    cert=m.solve(time_limit,incumbent=incumbent,backend=backend)
    x=cert.pop('x')
    cert.pop('runtime_s')
    measured.update(cert.pop('timing'))
    if x is None:
        return {'status':cert['status'],'certificate':cert}
    return verify(decode(x),cert)

def present(needs,lanes,plan,checked,cert):
    cost, unmet, used, trips = checked
    baseline = math.fsum(qty*penalty for qty,penalty in needs.values())
    return {'status':cert['status'], 'certificate':cert,
            'moves':[{'from':l['from'],'to':l['to'],'product':sku,'units':qty}
                     for l,p in zip(lanes,plan,strict=True) for sku,qty in p.items()],
            'trips':trips, 'receiving_used':used, 'total_cost':round(cost,2),
            'do_nothing_cost':round(baseline,2), 'saving_vs_do_nothing':round(baseline-cost,2),
            'unmet':[{'warehouse':w,'product':p,'units':q} for (w,p),q in unmet.items()],
            'verification':{'feasible':True,'objective_recomputed':round(cost,2)}}


def solve_transfers(donors, needs, dock, lanes, *, strategy='milp', time_limit=5.,
                    seed=311, iterations=18, timing=None, checkpoint=None, donor_economics=None, backend="highs"):
    """Compute a replay-verified transfer plan from in-memory inputs.

    MILP time_limit is a solver setting. Wide search uses iterations and
    emits feasible checkpoints. Wall-time supervision belongs to the caller.
    """
    from ._validation import valid_number
    from .guided import settings

    if backend not in ('highs','gurobi') or (backend == 'gurobi' and strategy != 'milp'):
        raise ValueError('Gurobi متاح للتحسين الرياضي المباشر فقط.')
    if strategy not in ('milp','wide_search'):
        raise ValueError('استراتيجية التحويل غير معروفة')
    time_limit = valid_number(time_limit,.1,180)
    if len(lanes)>MAX_ROUTES:
        raise ValueError('عدد المسارات يتجاوز الحد المسموح')
    products=set()
    for table in (donors, needs):
        for key in table:
            if (not isinstance(key,tuple) or len(key)!=2
                    or not all(isinstance(part,str) and part for part in key)):
                raise ValueError('مفتاح المخزون يجب أن يضم معرّف موقع وصنف')
            products.add(key[1])
    donors={key:valid_number(amount,0,MAX_UNITS,integer=True) for key,amount in donors.items()}
    needs={key:(valid_number(units,0,MAX_UNITS,integer=True),valid_number(penalty,0,1e12))
           for key,(units,penalty) in needs.items()}
    dock={key:valid_number(amount,0,MAX_UNITS,integer=True) for key,amount in dock.items()}
    known=set()
    clean_lanes=[]
    for lane in lanes:
        a,b=lane['from'],lane['to']
        if not isinstance(a,str) or not isinstance(b,str) or not a or a==b or b not in dock or (a,b) in known:
            raise ValueError('مسار مكرر أو غير صالح أو دون سعة استقبال')
        known.add((a,b))
        if not isinstance(lane['source'],str) or not lane['source'].strip():
            raise ValueError('مصدر كلفة المسار مطلوب')
        weights={}
        costs={}
        for sku,cost in lane['unit_costs'].items():
            if not isinstance(sku,str) or not sku or sku not in lane['weights']:
                raise ValueError('يلزم معرّف الصنف ووزن صالح على المسار')
            products.add(sku)
            costs[sku]=valid_number(cost,0,1e12)
            weights[sku]=valid_number(lane['weights'][sku],1,MAX_UNITS,integer=True)
        if len(products)>MAX_PRODUCTS:
            raise ValueError('عدد الأصناف يتجاوز الحد المسموح')
        clean_lanes.append({**lane,'capacity':valid_number(lane['capacity'],0,MAX_UNITS,integer=True),
                            'fixed':valid_number(lane['fixed'],0,1e12),
                            'eta_days':valid_number(lane['eta_days'],0,365,integer=True),
                            'unit_costs':costs,'weights':weights})
    if len(products)>MAX_PRODUCTS:
        raise ValueError('عدد الأصناف يتجاوز الحد المسموح')
    economics = {}
    for key, (safe, margin) in (donor_economics or {}).items():
        if key not in donors:
            raise ValueError('بيانات فاقد المانح تحتاج إلى رصيد قابل للتحويل')
        economics[key] = (valid_number(safe,0,MAX_UNITS,integer=True), valid_number(margin,0,1e12))
    options = settings({'seed':seed,'iterations':iterations}) if strategy=='wide_search' else None
    return optimize(donors,needs,dock,clean_lanes,time_limit,timing=timing,search=options,checkpoint=checkpoint,economics=economics,backend=backend)
