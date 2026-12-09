"""Repeatable adaptive large-neighborhood search for shared transfer plans."""
import math
from time import perf_counter

import numpy as np
from scipy.optimize import linprog
from scipy.sparse import vstack

from ._validation import valid_number


DEFAULT_SEED = 311
NEIGHBORHOODS = ('route','receiver','product')
FORMULA = 'or-wide-transfer-v2'
THRESHOLDS = (.05,.20,.50)


def settings(values):
    return {'seed':valid_number(values.get('seed',DEFAULT_SEED),0,2**32-1,integer=True),
            'iterations':valid_number(values.get('iterations',18),1,60,integer=True)}


def relax(m,timing,*,guided=False):
    started=perf_counter()
    matrix=m.matrix().tocsr()
    lower=np.asarray(m.row_lower)
    upper=np.asarray(m.row_upper)
    equal=lower==upper
    le=np.isfinite(upper)&~equal
    ge=np.isfinite(lower)&~equal
    inequalities=vstack((matrix[le],-matrix[ge]),format='csc')
    equalities=matrix[equal].tocsc()
    rhs=np.concatenate((upper[le],-lower[ge]))
    timing['matrix_s']+=perf_counter()-started
    started=perf_counter()
    call={'c':np.asarray(m.cost),'A_ub':inequalities,'b_ub':rhs,'A_eq':equalities,'b_eq':lower[equal],
          'bounds':np.column_stack((np.asarray(m.lb),np.asarray(m.ub)))}
    method='highs-ds' if guided else 'highs-ipm'
    if guided:
        raw=linprog(**call,method=method,options={'maxiter':1200})
        if raw.status==1:
            method='highs-ipm'
            raw=linprog(**call,method=method,options={'time_limit':180.})
    else:
        raw=linprog(**call,method=method,options={'time_limit':180.})
    timing['solve_s']+=perf_counter()-started
    started=perf_counter()
    checked=m._verified(raw.x,matrix,relaxation=True)
    if raw.status!=0 or checked is None:
        timing['verify_s']+=perf_counter()-started
        return None
    # Independently reprice the returned dual. Minimizing the residual over
    # the variable box remains a valid lower bound even with dual rounding.
    lam=np.minimum(0.,raw.ineqlin.marginals)
    nu=raw.eqlin.marginals
    residual=np.asarray(m.cost)-inequalities.T@lam-equalities.T@nu
    box=np.minimum(residual*np.asarray(m.lb),residual*np.asarray(m.ub))
    terms=np.concatenate((rhs*lam,lower[equal]*nu,box))
    bound=math.fsum(terms)-max(1e-6,math.fsum(abs(v) for v in terms)*1e-10)
    timing['verify_s']+=perf_counter()-started
    return bound,checked[1],method


def optimize(m,active,trips,shortages,incumbent,donors,needs,dock,lanes,
             options,verify,checkpoint,timing,decode,economics=None,loss_vars=None):
    from .transfers import build, replay

    rng=np.random.default_rng(options['seed'])
    started=perf_counter()
    space=math.fsum(math.log10(m.ub[i]+1) for f in active for i in f.values())+sum(t is not None for t in trips)*math.log10(2)
    count=0
    neighborhoods=[]
    thresholds=[]
    restricted_solves=0
    lp_method=None
    bound=0.
    bound_source='NONNEGATIVE_COSTS'
    best=incumbent
    best_cost=math.fsum(m.cost[i]*v for i,v in enumerate(best))
    served=[i for i,f in enumerate(active) if f]
    penalties={key:v[1] for key,v in needs.items()}
    q_data=[[(sku,index,lanes[i]['weights'][sku],max(0,penalties[(lanes[i]['to'],sku)]-m.cost[index]))
             for sku,index in group.items()] for i,group in enumerate(active)]
    rank=[sorted(row,key=lambda c:(-c[3]/c[2],c[0])) for row in q_data]
    for i in served:
        for _,q,_,_ in rank[i]:
            m.row([(q,1),(trips[i],-m.ub[q])],upper=0)
    lane_values=[sum(min(m.ub[q],lanes[i]['capacity']//w)*gain for _,q,w,gain in row)
                 for i,row in enumerate(rank)]
    priorities=sorted(served,key=lambda i:(-(lane_values[i]-lanes[i]['fixed']),i))

    def greedy(order):
        remaining=donors.copy()
        demand={k:d[0] for k,d in needs.items()}
        storage=dock.copy()
        plan=[{} for _ in lanes]
        for i in order:
            ln=lanes[i]
            source,dest=ln['from'],ln['to']
            slack=min(ln['capacity'],storage[dest])
            gain_sum=used=0
            for sku,index,weight,gain in rank[i]:
                if gain<=0 or slack<weight:
                    continue
                q=min(remaining[(source,sku)],demand[(dest,sku)],slack//weight)
                if q:
                    plan[i][sku]=q
                    slack-=q*weight
                    used+=q*weight
                    gain_sum+=q*gain
            if gain_sum>ln['fixed']:
                for sku,q in plan[i].items():
                    remaining[(source,sku)]-=q
                    demand[(dest,sku)]-=q
                storage[dest]-=used
            else:
                plan[i].clear()
        return plan

    def encode_loss(x, lane_flows, variables):
        lane_flows = list(lane_flows)
        for key, index in (variables or {}).items():
            warehouse, sku = key
            sent = sum(x[flows[sku]] for lane, flows in lane_flows
                       if lane['from'] == warehouse and sku in flows)
            x[index] = max(0, sent - economics[key][0])

    def encoded(plan):
        x=incumbent.copy()
        for i,contents in enumerate(plan):
            if contents:
                x[trips[i]]=1
            for sku,q in contents.items():
                x[active[i][sku]]=q
                x[shortages[(lanes[i]['to'],sku)]]-=q
        encode_loss(x, zip(lanes, active, strict=True), loss_vars)
        return x

    def publish():
        cert={'status':'OPTIMAL' if best_cost-bound<=1e-6 else 'SEARCH_BEST_FOUND',
              'objective':best_cost,'dual_bound':bound,'bound':bound,
              'bound_source':bound_source,'gap':max(0,best_cost-bound)/max(abs(best_cost),1e-10),
              'search_space_log10':round(space,9),'candidates_evaluated':count,
              'iterations':len(neighborhoods),'seed':options['seed'],'neighborhoods_used':sorted(set(neighborhoods)),
              'restricted_solves':restricted_solves,'threshold_ladder':list(thresholds),
              'lp_method':lp_method,
              'replay_verified':True,'timed_out':False,'dimensions':m.dimensions(),'formula':FORMULA}
        result=verify(decode(best),cert)
        if result['status']=='VERIFICATION_FAILED':
            raise RuntimeError('فشل تحقق مرشح بحث التحويل')
        return result

    def consider(plan):
        nonlocal best,best_cost,count
        count+=1
        checked=replay(donors,needs,dock,lanes,plan,economics)
        if checked is not None and checked[0]<best_cost-1e-6:
            best,best_cost=encoded(plan),checked[0]
            if checkpoint:
                checkpoint(publish())
            return True
        return False

    consider(greedy(priorities))
    if checkpoint:
        checkpoint(publish())
    def solve(*args,model=m,**kwargs):
        result=model.solve(*args,**kwargs)
        for key,value in result['timing'].items():
            timing[key]+=value
        return result

    relaxation=relax(m,timing,guided=True)
    if relaxation is not None:
        objective,x,lp_method=relaxation
        bound=max(0.,objective)
        bound_source='LP_RELAXATION'
        consider(decode(np.floor(x+1e-9)))
        # Open routes from the relaxed flows, with a stable order for equal scores.
        relaxed=sorted(served,key=lambda i:(-x[trips[i]],-lane_values[i],i))
        consider(greedy(relaxed))
        if checkpoint:
            checkpoint(publish())
    else:
        relaxed=priorities

    # Solve fixed-open subsets. The LP allocation is rounded down; replay
    # charges actual trips and all remaining shortage.
    original_ub=m.ub.tolist()
    fixed_costs={j:m.cost[j] for j in trips if j is not None}

    def open_set(pool):
        opened=set(pool)
        for i in served:
            j=trips[i]
            m.ub[j]=float(i in opened)
            m.cost[j]=0.
            if i in opened:
                m.lb[j]=1.
        try:
            result=relax(m,timing)
        finally:
            for i in served:
                j=trips[i]
                m.lb[j]=0.
                m.ub[j]=1.
                m.cost[j]=fixed_costs[j]
        if result is not None:
            consider(decode(np.floor(result[1]+1e-9)))

    if served:
        open_set(served)
        open_set(relaxed[:max(1,round(len(served)*.85))])
        if checkpoint:
            checkpoint(publish())

    if relaxation is not None:
        # A masked lane is removed from the smaller MIP entirely. Its objective
        # is a feasible candidate on replay, never a bound on the full model.
        solved={}
        for threshold in THRESHOLDS:
            chosen=tuple(i for i in served if x[trips[i]]>=threshold-1e-9)
            before=best_cost
            if chosen in solved:
                record={**solved[chosen],'status':'REUSED'}
            elif not chosen or len(chosen)==len(served):
                record={'status':'NO_SMALLER_MODEL','open_candidates':len(chosen),'accepted':False}
            else:
                subset_lanes = [lanes[i] for i in chosen]
                subset_loss = {}
                subset,flows,trip_ids,unmet,start=build(donors,needs,dock,subset_lanes,economics,subset_loss)
                plan=greedy(sorted(chosen,key=lambda i:(-x[trips[i]],i)))
                consider(plan)
                options_by_lane=[]
                for i,f,trip in zip(chosen,flows,trip_ids,strict=True):
                    start[trip]=int(bool(plan[i]))
                    for sku,q in f.items():
                        start[q]=plan[i].get(sku,0)
                        start[unmet[lanes[i]['to'],sku]]-=start[q]
                    options_by_lane.append([f[sku] for sku,_,_,_ in rank[i] if sku in f])
                encode_loss(start, zip(subset_lanes, flows, strict=True), subset_loss)
                free={group[level] for level in range(1+260//len(chosen)) for group in options_by_lane
                      if level<len(group)}
                free=set(sorted(free)[:260])
                for f,trip in zip(flows,trip_ids,strict=True):
                    if not any(q in free for q in f.values()):
                        subset.lb[trip]=subset.ub[trip]=start[trip]
                    for q in f.values():
                        if q not in free:
                            subset.lb[q]=subset.ub[q]=start[q]
                result=solve(180.,model=subset,incumbent=start,node_limit=1)
                restricted_solves+=1
                accepted=False
                if result['x'] is not None:
                    restricted={i:{sku:int(result['x'][q]) for sku,q in f.items() if result['x'][q]>=1}
                                for i,f in zip(chosen,flows,strict=True)}
                    accepted=consider([restricted.get(i,{}) for i in range(len(lanes))])
                record={'status':result['status'],'open_candidates':len(chosen),'accepted':accepted or best_cost<before,
                        'free_quantities':len(free),'candidate_objective':result['objective'],
                        'improvement':round(before-best_cost,8)}
                solved[chosen]=record
            thresholds.append({'threshold':threshold,**record})
            if checkpoint:
                checkpoint(publish())

    def repair(kind):
        nonlocal bound,bound_source
        if kind=='route':
            i=int(rng.choice(served))
            group=[i]+[j for j in served if j!=i and (lanes[j]['from']==lanes[i]['from'] or
                                                      lanes[j]['to']==lanes[i]['to'])]
            chosen=[(i,q) for q in active[i].values()]
            chosen.extend((j,q) for j in group[1:] for q in active[j].values())
        elif kind=='receiver':
            dest=lanes[int(rng.choice(served))]['to']
            group=[i for i in served if lanes[i]['to']==dest]
            chosen=[(i,q) for i in group for q in active[i].values()]
        else:
            i=int(rng.choice(served))
            selected=sorted(active[i])
            products=set(rng.choice(selected,size=min(12,len(selected)),replace=False))
            chosen=[(j,q) for j in served for p,q in active[j].items() if p in products]
        if relaxation is not None:
            # RINS: closed agreements cannot carry quantities.
            chosen=[(i,q) for i,q in chosen if best[trips[i]] or x[trips[i]]>1e-8]
        if len(chosen)>260:
            sample=rng.choice(len(chosen),260,replace=False)
            chosen=[chosen[i] for i in sorted(sample)]
        q_free={q for _,q in chosen}
        lane_free={i for i,_ in chosen}
        if not q_free:
            return False
        fixed_trips=set(served)-lane_free
        if relaxation is not None:
            fixed_trips.update(i for i in lane_free if abs(x[trips[i]]-best[trips[i]])<=1e-8)
        for i,group in enumerate(active):
            if trips[i] is None:
                continue
            if i in fixed_trips:
                m.lb[trips[i]]=m.ub[trips[i]]=best[trips[i]]
            for q in group.values():
                if q not in q_free:
                    m.lb[q]=m.ub[q]=best[q]
        try:
            result=solve(180.,incumbent=best,node_limit=2)
        finally:
            for i,group in enumerate(active):
                if trips[i] is not None:
                    m.lb[trips[i]]=0.
                    m.ub[trips[i]]=1.
                for q in group.values():
                    m.lb[q]=0.
                    m.ub[q]=original_ub[q]
        improved=result['x'] is not None and consider(decode(result['x']))
        if not fixed_trips and len(q_free)==sum(map(len,active)):
            dual=result.get('mip_dual_bound')
            if dual is not None and bound<dual<=best_cost:
                bound,bound_source=dual,'HIGHS'
        return bool(improved)

    scores=np.ones(3)
    for step in range(options['iterations'] if served else 0):
        option=step%3 if step<3 else int(rng.choice(3,p=scores/scores.sum()))
        name=NEIGHBORHOODS[option]
        neighborhoods.append(name)
        if step%3==0:
            current={i for i,j in enumerate(trips) if j is not None and best[j]}
            closed=sorted(set(served)-current)
            opened=sorted(current)
            if opened and (step%9!=0 or not closed):
                current.remove(int(rng.choice(opened)))
            if closed and step%9!=3:
                current.add(int(rng.choice(closed)))
            if current:
                open_set(sorted(current))
        improved=repair(name)
        scores[option]=.85*scores[option]+(.9 if improved else .15)
        if checkpoint:
            checkpoint(publish())
    result=publish()
    timing['search_s']=perf_counter()-started
    return result
