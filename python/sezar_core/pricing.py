"""Single-item pricing sensitivity under supplied elasticity."""
import math

from . import inventory as or_core


FORMULA = 'or-pricing-v2'

ELASTICITY_MIN, ELASTICITY_MAX = -10.0, -0.0001

ROBUSTNESS = 0.25

def _units(q0, e, r):
    return max(0.0, q0 * (1 + e * (r - 1)))

def _profit(p0, c, q0, e, r):
    return (r * p0 - c) * _units(q0, e, r)

def optimise(price, base_units, elasticity, unit_cost, floor_margin=0.0, max_move=0.2,
             stock_cap=None, step=1, price_bounds=None, elasticity_range=None):
    n = or_core._num
    p0 = n(price, 'price', 0.01)
    q0 = n(base_units, 'base_units', 0)
    e = n(elasticity, 'elasticity', ELASTICITY_MIN, ELASTICITY_MAX)
    c = n(unit_cost, 'unit_cost', 0)
    margin = n(floor_margin, 'floor_margin', 0, 0.99)
    move = n(max_move, 'max_move', 0, 0.9)
    step = n(step, 'step', 0.01)
    cap = n(stock_cap, 'stock_cap', 0) if stock_cap is not None else None

    def solve(slope):
        ideal = (c * slope / p0 - (1 - slope)) / (2 * slope)
        lower = max(p0 * (1 - move), c / (1 - margin))
        upper = min(p0 * (1 + move), p0 * (1 - slope) / -slope)
        if price_bounds is not None:
            lower = max(lower, price_bounds[0])
            upper = min(upper, price_bounds[1])
        if cap is not None and q0 > 0:
            lower = max(lower, p0 * ((cap / q0) - (1 - slope)) / slope)
        first = math.ceil((lower - 1e-9) / step)
        last = math.floor((upper + 1e-9) / step)
        if first > last:
            return None, ideal
        target = min(max(ideal * p0 / step, first), last)
        candidates = (math.floor(target) * step, math.ceil(target) * step)
        best = max(candidates, key=lambda p: (_profit(p0, c, q0, slope, p / p0), -abs(p - p0)))
        return best, ideal

    best, r_star = solve(e)
    if best is None:
        return {'status': 'INFEASIBLE', 'reason': 'لا يوجد سعر صالح على شبكة الأسعار ضمن القيود'}

    def fulfilled_profit(slope, price):
        demand = _units(q0, slope, price / p0)
        return (price - c) * (min(demand, cap) if cap is not None else demand)

    current = fulfilled_profit(e, p0)
    chosen = fulfilled_profit(e, best)
    slopes = [e * (1 - ROBUSTNESS), e * (1 + ROBUSTNESS)]
    if elasticity_range is not None:
        slopes.extend(elasticity_range)
    sensitivity = []
    for slope in slopes:
        e2 = max(ELASTICITY_MIN, min(ELASTICITY_MAX, slope))
        alternative, _ = solve(e2)
        feasible = cap is None or _units(q0, e2, best / p0) <= cap + 1e-9
        sensitivity.append({'elasticity': round(e2, 4),
                            'best_price': round(alternative, 2) if alternative is not None else None,
                            'recommended_feasible': feasible,
                            'profit_at_recommended': round(fulfilled_profit(e2, best), 2),
                            'profit_at_current': round(fulfilled_profit(e2, p0), 2),
                            'profit_at_its_optimum': round(fulfilled_profit(e2, alternative), 2)
                            if alternative is not None else None})
    prices = [s['best_price'] for s in sensitivity]
    direction = (best > p0) - (best < p0)
    stable = all(p is not None and ((p > p0) - (p < p0)) == direction for p in prices)
    return {'status': 'OK', 'formula': FORMULA,
            'recommended_price': round(best, 2), 'current_price': p0,
            'change_pct': round((best / p0 - 1) * 100, 2),
            'units_at_recommended': round(_units(q0, e, best / p0), 1),
            'profit_at_recommended': round(chosen, 2), 'profit_at_current': round(current, 2),
            'profit_gain': round(chosen - current, 2),
            'unconstrained_optimum_price': round(r_star * p0, 2),
            'binding': [name for name, hit in (
                ('margin_floor', best - c / (1 - margin) < step),
                ('max_move', min(abs(best - p0 * (1 - move)), abs(best - p0 * (1 + move))) < step),
                ('stock_cap', cap is not None and abs(_units(q0, e, best / p0) - cap) < q0 * abs(e) * step / p0)
            ) if hit],
            'do_nothing': {'price': p0, 'profit': round(current, 2)},
            'robustness': {'elasticity_error': ROBUSTNESS, 'cases': sensitivity,
                           'direction_stable': stable}}
