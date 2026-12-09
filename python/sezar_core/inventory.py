"""Operations-research kernel: pure, deterministic, database-free.

Everything here is a closed-form formula or a seeded simulation, so every
output can be re-derived by hand. Nothing reads or writes the ledger; the
service modules (or_inventory, or_allocation, or_pricing) feed it approved
records and refuse to call it on anything else.

Formulas (standard, cited by name in every result):
  safety stock   SS  = z * sqrt(L*sigma_d^2 + mu_d^2*sigma_L^2)
  reorder point  ROP = mu_d*L + SS
  EOQ            Q*  = sqrt(2*D*S/H)
  critical ratio CR  = Cu/(Cu+Co)   (single-period / perishable)
"""
import math
import random
from statistics import NormalDist

SERVICE_MIN, SERVICE_MAX = 0.5, 0.9999
SIM_MAX_RUNS = 20000
SIM_MAX_DAYS = 730


class Invalid(ValueError):
    """Raised for inputs that cannot be used. The services turn it into a 422."""


def _num(value, name, low=None, high=None):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise Invalid(f'{name}: قيمة رقمية مطلوبة')
    if low is not None and value < low or high is not None and value > high:
        raise Invalid(f'{name}: خارج النطاق المسموح')
    return float(value)


def z_for_service(level):
    level = _num(level, 'service_level', SERVICE_MIN, SERVICE_MAX)
    return NormalDist().inv_cdf(level)


def demand_stats(series):
    """Mean and sample standard deviation of a daily demand series (zeros are real demand)."""
    if not isinstance(series, (list, tuple)) or len(series) < 2:
        raise Invalid('يلزم يومان على الأقل من الطلب')
    values = [_num(x, 'demand', 0) for x in series]
    mean = sum(values) / len(values)
    variance = sum((x - mean) ** 2 for x in values) / (len(values) - 1)
    return {'n': len(values), 'mean': mean, 'std': math.sqrt(variance)}


def safety_stock(mean, std, lead_time, service, lead_time_std=0.0):
    mean, std = _num(mean, 'mean', 0), _num(std, 'std', 0)
    lead_time = _num(lead_time, 'lead_time', 0.0001, 365)
    lead_time_std = _num(lead_time_std, 'lead_time_std', 0, 365)
    z = z_for_service(service)
    sigma = math.sqrt(lead_time * std ** 2 + mean ** 2 * lead_time_std ** 2)
    return {'z': z, 'sigma_lead_time_demand': sigma, 'safety_stock': z * sigma,
            'reorder_point': mean * lead_time + z * sigma, 'formula': 'SS=z*sqrt(L*sd^2+mu^2*sdL^2)'}


def eoq(annual_demand, order_cost, holding_cost_per_unit_year):
    d = _num(annual_demand, 'annual_demand', 0)
    s = _num(order_cost, 'order_cost', 0)
    h = _num(holding_cost_per_unit_year, 'holding_cost', 0.000001)
    quantity = math.sqrt(2 * d * s / h)
    orders = d / quantity if quantity else 0.0
    return {'order_quantity': quantity, 'orders_per_year': orders,
            'annual_cost': (orders * s + quantity / 2 * h) if quantity else 0.0,
            'formula': 'Q*=sqrt(2DS/H)'}


def critical_ratio_order(mean, std, underage_cost, overage_cost):
    """Single-period order quantity for perishable stock under normal demand."""
    mean, std = _num(mean, 'mean', 0), _num(std, 'std', 0)
    cu, co = _num(underage_cost, 'underage_cost', 0), _num(overage_cost, 'overage_cost', 0)
    if cu + co <= 0:
        raise Invalid('كلفة النقص والفائض لا تكونان صفراً معاً')
    ratio = cu / (cu + co)
    ratio = min(max(ratio, SERVICE_MIN / 5), SERVICE_MAX)
    z = NormalDist().inv_cdf(ratio)
    return {'critical_ratio': cu / (cu + co), 'order_quantity': max(0.0, mean + z * std),
            'formula': 'Q*=mu+z(CR)*sd'}


def whole_number(value, name, low, high):
    number = _num(value, name, low, high)
    if not number.is_integer():
        raise Invalid(f'{name}: قيمة صحيحة مطلوبة')
    return int(number)


def simulate_policy(history, start_stock, reorder_point, order_up_to, lead_time_days,
                    days=90, runs=2000, seed=20260101, review_period_days=1):
    """Bootstrap Monte Carlo of an (s, S) policy with a fixed lead time.

    Daily demand is resampled with replacement from the observed history, so
    no distribution is assumed. The seed makes a run reproducible.
    Returns stock-out probability (any lost sale in the horizon), fill rate
    and mean on-hand, with the sample size stated.
    """
    if not isinstance(history, (list, tuple)) or not 7 <= len(history) <= 3660:
        raise Invalid('المحاكاة تتطلب بين 7 و3660 يوماً من الطلب')
    values = [_num(x, 'demand', 0) for x in history]
    start = _num(start_stock, 'start_stock', 0)
    s = _num(reorder_point, 'reorder_point', 0)
    big_s = _num(order_up_to, 'order_up_to', 0)
    if big_s < s:
        raise Invalid('مستوى الطلب حتى أقل من نقطة إعادة الطلب')
    lead = whole_number(lead_time_days, 'lead_time_days', 0, 365)
    days = whole_number(days, 'days', 1, SIM_MAX_DAYS)
    runs = whole_number(runs, 'runs', 1, SIM_MAX_RUNS)
    seed = whole_number(seed, 'seed', 0, 2**53 - 1)
    review = whole_number(review_period_days, 'review_period_days', 1, 60)
    rng = random.Random(seed)
    stockouts = short_days = 0
    demand_total = lost_total = on_hand_sum = 0.0
    for _ in range(runs):
        stock, pipeline, hit = start, [], False
        for day in range(days):
            arrived = sum(q for due, q in pipeline if due <= day)
            pipeline = [(due, q) for due, q in pipeline if due > day]
            stock += arrived
            need = rng.choice(values)
            sold = min(stock, need)
            stock -= sold
            demand_total += need
            if need > sold:
                lost_total += need - sold
                hit = True
                short_days += 1
            on_hand_sum += stock
            position = stock + sum(q for _, q in pipeline)
            if day % review == 0 and position <= s and big_s > position:
                pipeline.append((day + lead + 1, big_s - position))
        stockouts += hit
    return {'runs': runs, 'days': days, 'seed': seed, 'review_period_days': review, 'history_days': len(values),
            'stockout_probability': stockouts / runs,
            'fill_rate': 1 - lost_total / demand_total if demand_total else None,
            'stockout_day_share': short_days / (runs * days),
            'mean_on_hand': on_hand_sum / (runs * days),
            'method': 'bootstrap Monte Carlo, (s,S) policy'}
