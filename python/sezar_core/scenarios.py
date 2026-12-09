"""Weighted fast-forward reduction in standardized weekly-demand space."""

import numpy as np
from scipy.spatial.distance import cdist

FORMULA = 'or-fast-forward-v1'
MAX_PATHS = 5000
DEFAULT_TOLERANCE = {'relative_distance':.25,'mean_error':.03,'cvar_error':.10}
MAX_FEATURE_CELLS = 8_000_000


def tail_average(values, weights, alpha=.9):
    order = np.argsort(-values,kind='stable')
    ranked_w = weights[order]
    before = np.r_[0.,np.cumsum(ranked_w[:-1])]
    used = np.minimum(ranked_w,np.maximum(0,1-alpha-before))
    return float(np.dot(values[order],used)/(1-alpha))


def features_for(paths):
    count,horizon,series = paths.shape
    # Retain each standardized weekly total. Refuse when features exceed the budget.
    weeks = (horizon+6)//7
    if count*weeks*series>MAX_FEATURE_CELLS:
        return None
    features = np.concatenate([paths[:,i:i+7].sum(axis=1,dtype=np.float32)
                               for i in range(0,horizon,7)],axis=1)
    features -= features.mean(axis=0)
    features /= np.maximum(1,features.std(axis=0))
    return features


def reduce_scenarios(paths,k,seed,stock=None,tolerance=None,*,shortage_cost=1.,overage_cost=0.,alpha=.9, checkpoints=None):
    count = len(paths)
    if paths.ndim!=3 or not 1<=k<=count<=MAX_PATHS:
        raise ValueError('أبعاد المسارات أو عدد الممثلين غير صالح')
    if tolerance is None:
        tolerance = DEFAULT_TOLERANCE.copy()
    totals = paths.sum(axis=(1,2),dtype=np.int64).astype(np.float64)
    # Explicit reference loss only for reduction fidelity, not a stock recommendation.
    stock = float(np.median(totals)) if stock is None else float(stock)
    if not (np.isfinite([stock,shortage_cost,overage_cost,alpha]).all()
            and stock>=0 and shortage_cost>=0 and overage_cost>=0 and 0<alpha<1):
        raise ValueError('مرجع خسارة المخزون غير صالح')
    losses = shortage_cost*np.maximum(0,totals-stock)+overage_cost*np.maximum(0,stock-totals)
    baseline = np.full(count,1./count)
    wanted = set(checkpoints) if checkpoints is not None else {k}
    if not wanted or any(type(x) is not int or not 1<=x<=k for x in wanted):
        raise ValueError('نطاق K غير صالح')
    selected = []
    results = {}
    def record(chosen, weights, relative):
        result = score(totals,losses,baseline,chosen,weights,relative,seed,stock,
                       tolerance,shortage_cost,overage_cost,alpha)
        if checkpoints is not None:
            # Keep scores only. Recompute the chosen prefix once after screening seeds.
            result.pop('indices')
            result.pop('weights')
        results[len(chosen)] = result

    if count in wanted:
        record(list(range(count)),baseline,0.)
    reduced_counts = wanted-{count}
    if reduced_counts:
        features = features_for(paths)
        # Protect the public route from a costly distance matrix over broad portfolios.
        if features is None:
            return {'status':'BLOCKED','formula':FORMULA,'seed':seed,
                    'missing':['نطاق سلاسل أصغر لحساب مسافة السيناريوهات ضمن الذاكرة والزمن']}
        distances = np.empty((count,count),dtype=np.float32)
        if features.shape[1] > 128:
            squared = np.einsum('ij,ij->i',features,features)
            transposed = np.ascontiguousarray(features.T)
            for begin in range(0,count,128):
                end = min(begin+128,count)
                block = features[begin:end] @ transposed
                block *= -2
                block += squared[begin:end,None]
                block += squared
                np.sqrt(np.maximum(block,0,out=block),out=block)
                distances[begin:end] = block
            np.fill_diagonal(distances,0)
        else:
            for begin in range(0,count,128):
                distances[begin:begin+128] = cdist(features[begin:begin+128],features,'euclidean')
        priority = np.random.default_rng(seed).permutation(count)
        allowed = np.ones(count,dtype=bool)
        nearest = np.full(count,np.inf,dtype=np.float32)
        owner = np.zeros(count,dtype=np.intp)
        avg_pairwise = distances.sum(dtype=np.float64)/(count*count)
        for _ in range(max(reduced_counts)):
            costs = np.empty(count,dtype=np.float64)
            for begin in range(0,count,128):
                costs[begin:begin+128] = np.minimum(distances[begin:begin+128],nearest).sum(axis=1,dtype=np.float64)
            costs[~allowed] = np.inf
            j = int(priority[np.argmin(costs[priority])])
            allowed[j]=False
            improve = distances[j]<nearest
            nearest[improve] = distances[j,improve]
            owner[improve] = len(selected)
            selected.append(j)
            if len(selected) in reduced_counts:
                # Each representative owns its original mass, even for duplicate paths.
                assignment=owner.copy()
                assignment[selected]=np.arange(len(selected))
                weights=np.bincount(assignment,minlength=len(selected)).astype(np.float64)/count
                relative=float(nearest.mean(dtype=np.float64)/avg_pairwise) if avg_pairwise else 0.
                record(list(selected),weights,relative)
    return results[k] if checkpoints is None else results


def score(totals,losses,baseline,selected,weights,relative,seed,stock,tolerance,shortage_cost,overage_cost,alpha):
    count,k=len(totals),len(selected)
    original_mean = float(totals.mean())
    reduced_mean = original_mean if k==count else float(np.dot(totals[selected],weights))
    before = tail_average(losses,baseline,alpha)
    after = before if k==count else tail_average(losses[selected],weights,alpha)
    full_loss_mean = float(losses.mean())
    reduced_loss_mean = full_loss_mean if k==count else float(np.dot(losses[selected],weights))
    errors = {'relative_distance':relative,'mean_error':abs(original_mean-reduced_mean)/max(1.,abs(original_mean)),
              'cvar_error':abs(before-after)/max(1.,abs(before))}
    if overage_cost or 'loss_mean_error' in tolerance:
        errors['loss_mean_error'] = abs(full_loss_mean-reduced_loss_mean)/max(1.,abs(full_loss_mean))
    tolerance = {**({'loss_mean_error':.08} if 'loss_mean_error' in errors else {}),**tolerance}
    return {'status':'OK' if all(errors[key]<=tolerance[key]+1e-12 for key in errors) else 'REDUCTION_ABOVE_TOLERANCE',
            'formula':FORMULA,'seed':seed,'indices':selected,'weights':weights.tolist(),'errors':errors,
            'tolerance':tolerance,'reference_stock_units':stock,'reference_cvar_level':alpha,'reference_loss_unit':'WEIGHTED_UNITS' if (shortage_cost,overage_cost)!=(1.,0.) else 'UNITS',
            'shortage_cost_weight':shortage_cost,'overage_cost_weight':overage_cost,
            'full_loss_mean':full_loss_mean,'reduced_loss_mean':reduced_loss_mean,
            'full_mean':original_mean,'reduced_mean':reduced_mean,'full_cvar':before,'reduced_cvar':after}

def stable_reduction(paths,minimum,maximum,seeds,tolerance,primary_seed,**costs):
    """Screen every integer K in a declared interval on the same scenarios."""
    seeds=sorted(set(seeds))
    if len(seeds)<5 or primary_seed not in seeds or not 1<=minimum<=maximum<=len(paths):
        raise ValueError('يلزم خمس بذور مختلفة على الأقل ونطاق K صالح')
    interval=range(minimum,maximum+1)
    checks={}
    for seed in seeds:
        evaluated=reduce_scenarios(paths,maximum,seed,tolerance=tolerance,checkpoints=interval,**costs)
        if evaluated.get('status')=='BLOCKED':
            return evaluated
        checks[seed]=evaluated
    eligible=[k for k in interval if all(checks[seed][k]['status']=='OK' for seed in seeds)]
    selected=eligible[0] if eligible else None
    examined=selected if selected is not None else maximum
    worst={key:max(checks[seed][examined]['errors'][key] for seed in seeds)
           for key in checks[seeds[0]][examined]['errors']}
    screen={'seeds':seeds,'minimum':minimum,'maximum':maximum,'selected_k':selected,
            'worst_errors':worst,'worst_errors_at_k':examined,
            'seed_results':[{'seed':seed,'status':checks[seed][examined]['status'],
                             'errors':checks[seed][examined]['errors']} for seed in seeds]}
    if selected is None:
        return {'status':'REDUCTION_ABOVE_TOLERANCE','tolerance':tolerance,'selection':screen}
    return {**reduce_scenarios(paths,selected,primary_seed,tolerance=tolerance,**costs),'selection':screen}
