"""Elasticity evidence gates and a held-out price-response fit."""
import math
from datetime import date, timedelta

import numpy as np
from scipy.stats import t

from ._validation import digest, dump


FORMULA = 'or-elasticity-observed-v1'

HISTORY_MONTHS = 12

MIN_INVOICE_DAYS = 8

MIN_CLIENTS = 3

def month_start(day, offset):
    year, month = divmod(day.year * 12 + day.month - 1 + offset, 12)
    return date(year, month + 1, 1)

def aggregate(data, start, end):
    units = sum(r['units'] for r in data)
    sales = math.fsum(r['sales'] for r in data)
    cost = math.fsum(r['expense'] for r in data)
    return {'start': start.isoformat(), 'end': end.isoformat(),
            'days': (end - start).days + 1, 'records': len(data),
            'invoice_days': len({r['order_date'] for r in data}),
            'client_count': len({r['customer'] for r in data}),
            'units': units, 'sales': sales, 'cost': cost,
            'price': sales / units if units else None, 'contribution': sales - cost,
            'batches': sorted({r['batch'] for r in data}), 'digest': digest(dump(data).encode())}

def comparable(data, start, end, uniform_price=True):
    if not data:
        return False
    summary = aggregate(data, start, end)
    return (summary['invoice_days'] >= MIN_INVOICE_DAYS and summary['client_count'] >= MIN_CLIENTS
            and all(r['discount'] == 0 and not r['promotion'] and r['price'] > 0 for r in data)
            and (not uniform_price or len({r['price'] for r in data}) == 1))

def fit(prices, demand, seasons):
    """Log-log slope with trend and annual seasonality, tested on the final three months."""
    log_price = np.log(prices / prices[0])
    log_demand = np.log(demand)
    phase = 2 * np.pi * np.array(seasons) / 12
    controls = np.column_stack((np.ones(len(prices)), np.linspace(-1, 1, len(prices)),
                                np.sin(phase), np.cos(phase)))
    design = np.column_stack((controls, log_price))
    holdout = 3
    train = slice(None, -holdout)
    test = slice(-holdout, None)
    if np.linalg.cond(design[train]) > 500 or np.linalg.cond(design) > 500:
        return {'status': 'INSUFFICIENT_DATA', 'reason': 'PRICE_CONFOUNDED_WITH_TREND_OR_SEASON'}
    coef = np.linalg.lstsq(design, log_demand, rcond=None)[0]
    fitted = np.linalg.lstsq(design[train], log_demand[train], rcond=None)[0]
    benchmark = np.linalg.lstsq(controls[train], log_demand[train], rcond=None)[0]
    model_mae = float(np.mean(np.abs(log_demand[test] - design[test] @ fitted)))
    baseline_mae = float(np.mean(np.abs(log_demand[test] - controls[test] @ benchmark)))
    residual = log_demand - design @ coef
    dof = len(prices) - len(coef)
    # Bartlett two-lag HAC covariance and finite-sample adjustment.
    score = design * residual[:, None]
    sandwich = score.T @ score
    for lag in (1, 2):
        cross = score[lag:].T @ score[:-lag]
        sandwich += (1 - lag / 3) * (cross + cross.T)
    bread = np.linalg.inv(design.T @ design)
    spread = float(t.ppf(.975, dof) * np.sqrt(max(0., (bread @ sandwich @ bread)[-1, -1] * len(prices) / dof)))
    elasticity = float(coef[-1])
    interval = [elasticity - spread, elasticity + spread]
    diagnostics = {'signal_interval_95': interval, 'holdout_months': holdout,
                   'holdout_log_mae': model_mae, 'no_price_log_mae': baseline_mae}
    if (not -10 <= interval[0] <= elasticity <= interval[1] <= -.0001 or fitted[-1] >= 0
            or baseline_mae <= 1e-9 or model_mae >= .9 * baseline_mae):
        return {'status': 'INSUFFICIENT_DATA', 'reason': 'WEAK_PRICE_SIGNAL', **diagnostics}
    return {'status': 'OK', 'elasticity': elasticity, **diagnostics}


def estimate_months(monthly_records, as_of):
    """Estimate for one SKU/scope from twelve completed months.

    The caller supplies approved invoice dictionaries keyed by ISO month.
    Ownership, approval and completeness at source remain caller duties.
    """
    if type(as_of) is not date:
        raise ValueError('استخدم datetime.date لتاريخ القطع')
    months, cohorts, seasons = [], [], []
    scope = None
    for offset in range(-HISTORY_MONTHS, 0):
        start = month_start(as_of, offset)
        end = month_start(as_of, offset + 1) - timedelta(days=1)
        key = start.strftime('%Y-%m')
        data = monthly_records.get(key, [])
        try:
            start_iso, end_iso = start.isoformat(), end.isoformat()
            valid = all(
                isinstance(r['order_date'], str) and start_iso <= r['order_date'] <= end_iso
                and date.fromisoformat(r['order_date']).isoformat() == r['order_date']
                and r['warehouse'] and r['customer'] and r['batch']
                and all(type(r[f]) in (int,float) and math.isfinite(r[f]) for f in
                        ('units','price','sales','expense','discount'))
                and r['units'] > 0 and r['sales'] > 0 and r['expense'] >= 0 for r in data)
            valid = valid and comparable(data, start, end)
        except (ValueError, TypeError, KeyError):
            valid = False
        if not valid:
            return {'status':'INSUFFICIENT_DATA', 'reason':'NONCOMPARABLE_MONTH', 'month':key}
        identities={(r['warehouse'],r.get('product')) for r in data}
        if len(identities)!=1 or (scope is not None and scope!=identities):
            return {'status':'INSUFFICIENT_DATA','reason':'MIXED_SCOPE','month':key}
        scope = identities
        months.append(aggregate(data,start,end))
        cohorts.append({r['customer'] for r in data})
        seasons.append(start.month)
    if any(len(a & b) / len(a | b) < .8 for a, b in zip(cohorts, cohorts[1:])):
        return {'status':'INSUFFICIENT_DATA','reason':'CUSTOMER_MIX_CHANGED'}
    prices = np.array([m['price'] for m in months])
    moves = np.diff(prices[:-3]) / prices[:-4]
    if sum(moves >= .02) < 2 or sum(moves <= -.02) < 2:
        return {'status':'INSUFFICIENT_DATA','reason':'INADEQUATE_PRICE_VARIATION'}
    demand = np.array([m['units']/m['days'] for m in months])
    try:
        result = fit(prices,demand,seasons)
    except np.linalg.LinAlgError:
        return {'status':'INSUFFICIENT_DATA','reason':'NUMERICALLY_UNSTABLE_PRICE_SIGNAL'}
    return {**result, 'formula':FORMULA,'history_start':months[0]['start'],'history_end':months[-1]['end'],
            'months':len(months),'observed_price_range':[float(min(prices)),float(max(prices))],
            'baseline':months[-1], 'batches':sorted({b for m in months for b in m['batches']}),
            'history_digest':digest(dump([m['digest'] for m in months]).encode())}
