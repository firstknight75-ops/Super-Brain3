"""Forecasting and backtests over observed demand arrays."""
import calendar as gregorian
from dataclasses import dataclass
from datetime import date, timedelta
import warnings

import numpy as np

from ._calendar import hijri_marks


FORMULA = 'or-joint-demand-v1'

MAX_SERIES = 3000

MAX_CELLS = 48_000_000

HISTORY_DAYS = 900

INTERMITTENT_ZERO = .35

LEVELS = (.1,.5,.9)

MIN_DAYS = 28

CENSORING_THRESHOLD = .9

DAILY_REFS = ('weekly_naive','four_week_mean')

MONTHLY_REFS = ('monthly_last_value','monthly_snaive12','monthly_wma3','monthly_holt','monthly_croston_sba')

NAMES = ('probabilistic',*DAILY_REFS,*MONTHLY_REFS)

@dataclass(frozen=True)
class Calendar:
    weekday: np.ndarray
    event: np.ndarray
    month: np.ndarray

def calendar(start, length):
    dates = [start + timedelta(days=i) for i in range(length)]
    marks = hijri_marks({p.year for p in dates})
    events = np.zeros(length, dtype=np.int8)
    for mark in marks:
        day = date.fromisoformat(mark['date'])
        offset = (day-start).days
        if mark['name'] == 'بداية رمضان':
            size, kind = 29, 1
        elif mark['name'] == 'عيد الفطر':
            size, kind = 3, 2
        else:
            size, kind = 3, 3
        if offset+size>0 and offset<length:
            events[max(0,offset):min(length,offset+size)] = kind
    return Calendar(np.array([p.weekday() for p in dates]),events,
                    np.array([p.year*12+p.month-1 for p in dates]))

def median(values, axis=0):
    with warnings.catch_warnings():
        warnings.simplefilter('ignore', RuntimeWarning)
        return np.nanmedian(values,axis=axis)

def average(values):
    count = np.isfinite(values).sum(axis=0)
    total = np.nansum(values,axis=0)
    return np.divide(total,count,out=np.full(total.shape,np.nan,dtype=np.float32),where=count>0)

def ratio(a,b, default=1.):
    a,b = np.broadcast_arrays(a,b)
    return np.divide(a,b,out=np.full(a.shape,default,dtype=np.float32),
                     where=np.isfinite(a)&np.isfinite(b)&(b>0))

def profile(y, cal, end):
    hist = y[:end]
    pos = np.where(hist>0,hist,np.nan)
    n = np.isfinite(hist).sum(axis=0)
    zero = (hist==0).sum(axis=0)
    intermittent = ratio(zero,n,0.) > INTERMITTENT_ZERO
    regular_level = median(hist[-56:])
    size = median(pos[-112:])
    size = np.nan_to_num(np.where(np.isfinite(size),size,median(pos)),nan=0.)
    base = np.nan_to_num(np.where(intermittent,size,regular_level),nan=0.)
    occ = ratio(n-zero,n,0.)
    recent_start = max(0,end-112)
    recent = np.where(intermittent[None,:],pos,hist)
    # Holiday days are omitted from the weekday factors before their effect is estimated.
    weekday = np.vstack([ratio(median(recent[recent_start:end][(cal.weekday[recent_start:end]==i) &
                                                (cal.event[recent_start:end]==0)]),base)
                         for i in range(7)]).clip(.2,3)
    weekday /= weekday.mean(axis=0)
    adjusted = ratio(recent,weekday[cal.weekday[:end]],np.nan)
    annual = np.ones((12,y.shape[1]),dtype=np.float32)
    seasonal_hist = max(0,end-730)
    if end>=730:
        for i in range(12):
            mask = (cal.month[seasonal_hist:end]%12==i)&(cal.event[seasonal_hist:end]==0)
            annual[i] = ratio(median(adjusted[seasonal_hist:end][mask]),base).clip(.4,2.5)
        annual /= annual.mean(axis=0)
    seasonal = annual[cal.month[:end]%12]
    adjusted = ratio(adjusted,seasonal,np.nan)
    holidays = np.ones((4,y.shape[1]),dtype=np.float32)
    normal = median(adjusted[cal.event[:end]==0])
    for i in range(1,4):
        marked = adjusted[cal.event[:end]==i]
        if len(marked)>=3:
            stat = ratio(median(marked),normal).clip(.25,4)
            holidays[i] = np.where(np.isfinite(marked).sum(axis=0)>=3,stat,1)
    return base,weekday,annual,holidays,intermittent,occ

def central(params, cal, idx):
    base,weekday,annual,holiday,_,_ = params
    return base * weekday[cal.weekday[idx]] * annual[cal.month[idx]%12] * holiday[cal.event[idx]]

def reference_points(y, cal, end, indices):
    hist = y[:end]
    n = y.shape[1]
    weekly = np.vstack([np.where(np.isfinite(hist[end-7+(i%7)]),hist[end-7+(i%7)],
                                  average(hist[-28:][cal.weekday[end-28:end]==cal.weekday[end+i]]))
                        for i in range(len(indices))])
    flat = np.broadcast_to(average(hist[-28:]),(len(indices),n))
    complete = []
    monthly = []
    months = cal.month[:end]
    # A partial first or current month is never used.
    for code in np.unique(months):
        data = hist[months==code]
        if len(data)!=gregorian.monthrange(int(code)//12,int(code)%12+1)[1]:
            continue
        totals = np.nansum(data,axis=0)
        totals[~np.isfinite(data).all(axis=0)] = np.nan
        complete.append(int(code)); monthly.append(totals.astype(np.float32))
    if len(monthly)<3:
        return weekly,flat,*(np.full_like(flat,np.nan) for _ in MONTHLY_REFS)
    m = np.asarray(monthly)
    last = m[-1]
    level = m[0].copy(); trend = np.zeros_like(level)
    z = np.zeros(n,dtype=np.float32); p = np.ones(n,dtype=np.float32)
    since = np.zeros(n,dtype=np.float32); seen = np.zeros(n,dtype=bool)
    complete_history = np.isfinite(m).all(axis=0)
    for row in m:
        prev = level
        level = .3*row+.7*(level+trend)
        trend = .1*(level-prev)+.9*trend
        since += 1
        hits = row>0
        z[hits] = np.where(seen[hits],.2*row[hits]+.8*z[hits],row[hits])
        p[hits] = np.where(seen[hits],.2*since[hits]+.8*p[hits],since[hits])
        since[hits] = 0
        seen |= hits
    croston = np.where(complete_history,.9*z/np.maximum(p,1),np.nan)
    future = cal.month[indices]
    lookup = dict(zip(complete,monthly,strict=True))
    days = np.array([gregorian.monthrange(int(c)//12,int(c)%12+1)[1] for c in future],dtype=np.float32)[:,None]
    h = (future-complete[-1])[:,None]
    wma = {}
    tail = list(m[-3:])
    for c in range(complete[-1]+1,int(future[-1])+1):
        wma[c] = .55*tail[-1]+.30*tail[-2]+.15*tail[-3]
        tail.append(wma[c])
    naive = np.vstack([lookup.get(int(c)-12,np.full(n,np.nan,dtype=np.float32))
                       if len(monthly)>=25 else np.full(n,np.nan,dtype=np.float32) for c in future])
    return weekly,flat,last/days,naive/days,np.vstack([wma[int(c)] for c in future])/days,np.maximum(0,level+h*trend)/days,croston/days

def quantile_offsets(errors):
    with warnings.catch_warnings():
        warnings.simplefilter('ignore',RuntimeWarning)
        return np.nanquantile(errors,LEVELS,axis=0).astype(np.float32)

def pinball(q, observed):
    delta = observed[None,:,:]-q
    lev = np.array(LEVELS)[:,None,None]
    return np.maximum(delta*lev,delta*(lev-1))

def backtest(y, cal, weeks=8, block=7, seed=31102):
    end = len(y)
    aggregate = {name:np.zeros(6,dtype=np.float64) for name in NAMES}
    used = expected_observations = 0
    for origin in range(end-weeks*7,end,7):
        if origin<MIN_DAYS+14:
            continue
        future = np.arange(origin,origin+7)
        obs = y[future]
        expected_observations += int(np.isfinite(obs).sum())
        joint,_ = trajectories(y[:origin],cal,128,7,block,(seed+origin)%(2**32))
        p = path_quantiles(joint) if joint is not None else np.full((3,7,y.shape[1]),np.nan)
        train_pos = np.arange(max(7,origin-84),origin)
        fixed_baseline_errors = y[train_pos]-y[train_pos-7]
        refs = reference_points(y,cal,origin,future)
        offsets = quantile_offsets(fixed_baseline_errors)
        candidates = [p]+[np.maximum(0,r[None,:,:]+offsets[:,None,:]) for r in refs]
        for name,q in zip(NAMES,candidates,strict=True):
            both = np.isfinite(obs)&np.isfinite(q).all(axis=0)
            if not np.any(both):
                continue
            actual = obs[both]
            med = q[1][both]
            a = aggregate[name]
            a += (int(both.sum()),float(np.sum(pinball(q,obs)[:,both])/len(LEVELS)),
                  int(((actual>=q[0][both])&(actual<=q[-1][both])).sum()),
                  float(np.sum(med-actual)),float(np.sum(np.abs(med-actual))),float(np.sum(actual)))
        used += 1
    summary = {}
    for name,(n,loss,inside,bias,absolute,volume) in aggregate.items():
        summary[name] = None if not n else {'observations':int(n),'pinball':round(loss/n,8),
                                           'coverage_p10_p90':round(inside/n,8),
                                           'mean_bias_units':round(bias/n,8),
                                           'wape':round(absolute/volume,8) if volume else None,'absolute_error_units':round(absolute,4)}
    possible = expected_observations
    comparable = [(v['pinball'],name) for name,v in summary.items()
                  if name!='probabilistic' and v and v['observations']==possible]
    best = min(comparable,default=(None,None))[1]
    monthly_compared = all(summary[name] is not None and summary[name]['observations']==possible for name in MONTHLY_REFS)
    candidate = summary['probabilistic']
    qualified = bool(used>=weeks and best and monthly_compared and candidate
                     and candidate['observations']==possible and candidate['pinball']<summary[best]['pinball']
                     and abs(candidate['coverage_p10_p90']-.8)<=.15)
    reason = ('BENCHMARKS_INCOMPLETE' if not monthly_compared else
              'VALIDATION_WINDOW_TOO_SHORT' if used<weeks else
              'OUTPERFORMED_AND_CALIBRATED' if qualified else 'NO_OUT_OF_SAMPLE_ADVANTAGE')
    return {'weeks':used,'nominal_coverage':.8,'coverage_tolerance':.15,'models':summary,
            'best_reference':best,'qualified':qualified,'reason':reason}

def monthly_validation(y, cal, block, seed):
    """Score complete historical monthly totals with common cut-off dates."""
    months = cal.month[:len(y)]
    roll = []
    for month in np.unique(months)[-5:]:
        ids = np.flatnonzero(months==month)
        days = gregorian.monthrange(int(month)//12,int(month)%12+1)[1]
        origin = int(ids[0])
        if len(ids)!=days or origin<MIN_DAYS+14:
            continue
        actual = np.sum(y[ids],axis=0)
        valid = np.isfinite(actual)
        if not valid.any():
            continue
        paths,_ = trajectories(y[:origin],cal,128,days,block,(seed+origin)%(2**32))
        refs = reference_points(y,cal,origin,ids)[2:]
        past = y[max(7,origin-84):origin]-y[max(7,origin-84)-7:origin-7]
        offsets = quantile_offsets(past)*np.sqrt(days)
        pool = [(name,np.maximum(0,ref.sum(axis=0)[None,:]+offsets))
                for name,ref in zip(MONTHLY_REFS,refs,strict=True)]
        if paths is not None:
            pool.insert(0,('probabilistic',np.quantile(paths.sum(axis=1,dtype=np.int64),LEVELS,axis=0)))
        scores = {}
        for name,qs in pool:
            both = valid&np.isfinite(qs).all(axis=0)
            if np.any(both):
                scores[name] = {'observations':int(both.sum()),'pinball_units':round(
                    float(pinball(qs[:,None,both],actual[None,both]).mean()),8)}
        roll.append({'calendar_month':f'{int(month)//12:04d}-{int(month)%12+1:02d}',
                     'forecast_origin_day_offset':origin,'scores':scores})
    return roll

def trajectories(y, cal, n, horizon, block, seed, chosen='probabilistic', first=0, count=None):
    end,series = y.shape
    count = n if count is None else count
    idx = np.arange(end,end+horizon)
    lim = max(0,end-182)
    src = np.arange(lim,end)
    params = profile(y,cal,end)
    historical = central(params,cal,src)
    future = central(params,cal,idx)
    _,_,_,_,intermittent,_ = params
    hist = y[src]
    if chosen!='probabilistic':
        r = reference_points(y,cal,end,idx)
        pos = (*DAILY_REFS,*MONTHLY_REFS).index(chosen)
        future = r[pos]
        if not np.isfinite(future).all():
            future = r[1]
            chosen = 'four_week_mean'
        lag = np.roll(hist,7,axis=0)
        lag[:7] = np.nan
        errors = hist-lag
        intermittent = np.zeros(series,dtype=bool)
    else:
        errors = hist-historical
    scale = np.maximum(1,median(np.abs(errors)))
    scale = np.nan_to_num(scale,nan=1.)
    standardized = (errors/scale).astype(np.float32)
    # Match the weekday of the first day of each block and sample a single
    # historical block for all series, preserving observed joint shocks.
    valid = np.isfinite(hist if chosen=='probabilistic' else standardized).all(axis=1)
    windows = np.flatnonzero(np.convolve(valid,np.ones(block,dtype=np.int16),'valid')==block)
    rng = np.random.default_rng(seed)
    offsets = []
    for begin in range(0,horizon,block):
        compatible = windows[cal.weekday[src[windows]]==cal.weekday[idx[begin]]]
        if not len(compatible):
            return None,chosen
        offsets.append(rng.choice(compatible,size=n)[first:first+count])
    paths = np.empty((count,horizon,series),dtype=np.int32)
    for j,found in enumerate(offsets):
        length = min(block,horizon-j*block)
        days = np.arange(j*block,j*block+length)
        for a in range(0,count,32):
            b = min(a+32,count)
            selected = found[a:b,None]+np.arange(length)
            adjustment = standardized[selected]*scale
            result = future[days]+adjustment
            if np.any(intermittent):
                sample = hist[selected]
                historical_safe = historical[selected]
                multiplier = ratio(sample,historical_safe,0.)
                intermittent_result = future[days]*multiplier
                result[...,intermittent] = intermittent_result[...,intermittent]
            paths[a:b,days[0]:days[-1]+1] = np.rint(np.clip(result,0,100_000_000)).astype(np.int32)
    return paths,chosen

def censored_quantities(y, inventory_events):
    """Reject observations only when dated approved movements prove exposure."""
    clean = y.copy()
    censored = np.zeros(y.shape,dtype=bool)
    known = np.zeros(y.shape,dtype=bool)
    for i,deltas in inventory_events.items():
        net, first = 0, False
        for day in range(-1,len(y)):
            increases,decreases = deltas.get(day,(0,0))
            if increases or decreases:
                first = True
            opening_supply = net + increases
            net = opening_supply-decreases
            if day<0 or not first:
                continue
            known[day,i] = True
            if np.isfinite(y[day,i]) and (opening_supply<=0 or opening_supply<y[day,i] or net<=0):
                censored[day,i] = True
                clean[day,i] = np.nan
    return clean,censored,known

def audit_history(y):
    missing = []
    for i in range(y.shape[1]):
        observed = np.flatnonzero(np.isfinite(y[:,i]))
        if not len(observed) or len(observed)<MIN_DAYS or len(observed)/(len(y)-observed[0])<.9 or np.isfinite(y[-28:,i]).mean()<.9:
            missing.append(i)
    return missing

def evidence_coverage(observed,dated):
    n = observed.sum(axis=0)
    proved = (observed&dated).sum(axis=0)
    ratio_by_series = np.divide(proved,n,out=np.zeros(len(n),dtype=float),where=n>0)
    return {'by_series':ratio_by_series.tolist(),'dated_days':proved.tolist(),
            'observed_days':n.tolist(),'threshold':CENSORING_THRESHOLD,
            'confidence':'LOW' if np.any(ratio_by_series<CENSORING_THRESHOLD) else 'SUPPORTED',
            'basis':'أيام الطلب المرصود ذات حركة مخزون معتمدة مؤرخة في اليوم نفسه'}

def path_quantiles(paths, levels=LEVELS):
    # np.quantile can partition a copy. Slice across series to bound that copy.
    q = np.empty((len(levels),paths.shape[1],paths.shape[2]),dtype=np.int32)
    for index in range(0,paths.shape[2],48):
        q[:,:,index:index+48] = np.quantile(paths[:,:,index:index+48],levels,axis=0,method='inverted_cdf')
    return q

def aggregate_paths(paths, keys):
    labels = sorted(set(keys))
    combined = np.empty((paths.shape[0],paths.shape[1],len(labels)),dtype=np.int64)
    keys = np.asarray(keys)
    for i,key in enumerate(labels):
        combined[:,:,i] = paths[:,:,keys==key].sum(axis=2,dtype=np.int64)
    return labels,combined

def weekly_quantiles(paths, levels):
    rows = []
    for start in range(0,paths.shape[1],7):
        stop = min(start+7,paths.shape[1])
        week = paths[:,start:stop].sum(axis=1,dtype=np.int64)
        rows.append({'day_offset':start,'days':stop-start,
                     'by_series':np.quantile(week,levels,axis=0,method='inverted_cdf').tolist(),
                     'region':np.quantile(week.sum(axis=1,dtype=np.int64),levels).tolist()})
    return rows


def calendar_months(start, span):
    days = (start + timedelta(days=i) for i in range(span))
    return np.array([d.year * 12 + d.month - 1 for d in days])


def forecast(history, start, *, horizon=28, scenario_count=500, block_days=7,
             seed=31102, calendar_data=None):
    """Validate, backtest and forecast daily demand from caller-supplied history.

    History uses (day, series) shape and NaN for absent observations. An
    optional Calendar supplies events for the history and forecast horizon.
    """
    from ._validation import valid_number

    horizon = valid_number(horizon, 1, 90, integer=True)
    scenario_count = valid_number(scenario_count, 50, 5000, integer=True)
    block_days = valid_number(block_days, 2, 28, integer=True)
    seed = valid_number(seed, 0, 2**32 - 1, integer=True)
    if type(start) is not date:
        raise ValueError('استخدم datetime.date لتاريخ بداية سجل الطلب')
    history = np.asarray(history, dtype=np.float32)
    if (history.ndim != 2 or not 1 <= history.shape[1] <= MAX_SERIES
            or not 1 <= history.shape[0] <= HISTORY_DAYS
            or scenario_count * horizon * history.shape[1] > MAX_CELLS
            or np.isinf(history).any()
            or np.any((history < 0) | (history > 100_000_000))):
        raise ValueError('أبعاد الطلب أو قيمه خارج حدود المحرك')
    missing = audit_history(history)
    if missing:
        return {'status':'INSUFFICIENT_DATA', 'missing_series':missing}
    span = len(history) + horizon
    cal = calendar(start, span) if calendar_data is None else calendar_data
    if (not isinstance(cal, Calendar)
            or any(np.asarray(x).shape != (span,) for x in (cal.weekday, cal.event, cal.month))
            or not np.isin(cal.weekday, range(7)).all()
            or not np.isin(cal.event, range(4)).all()
            or not np.array_equal(cal.month, calendar_months(start, span))):
        raise ValueError('التقويم يجب أن يغطي التاريخ والأفق برموز صالحة')
    left = int(np.flatnonzero(np.isfinite(history).any(axis=1))[0])
    history = history[left:]
    cal = Calendar(np.asarray(cal.weekday, dtype=int)[left:],
                   np.asarray(cal.event, dtype=int)[left:],
                   np.asarray(cal.month, dtype=int)[left:])
    validation = backtest(history, cal, block=block_days, seed=seed)
    validation['monthly_aggregate'] = monthly_validation(history, cal, block_days, seed)
    selected = 'probabilistic' if validation['qualified'] else (validation['best_reference'] or 'four_week_mean')
    paths, chosen = trajectories(history, cal, scenario_count, horizon, block_days, seed, selected)
    if paths is None or not np.isfinite(paths).all():
        return {'status':'INSUFFICIENT_DATA', 'reason':'JOINT_PATHS_UNAVAILABLE', 'validation':validation}
    return {'status':'OK', 'formula':FORMULA, 'model_used':chosen, 'seed':seed,
            'validation':validation, 'paths':paths, 'quantile_levels':LEVELS,
            'quantiles':path_quantiles(paths), 'weekly_quantiles':weekly_quantiles(paths, LEVELS)}
