"""Scenario MILP for one SKU, with independent daily replay of every plan."""
import math
from dataclasses import dataclass
from itertools import accumulate
from statistics import fmean

import numpy as np
from scipy.optimize import Bounds, LinearConstraint, milp
from scipy.sparse import coo_matrix


@dataclass(frozen=True)
class Warehouse:
    code: str
    opening: int
    dispatch_reserve: int
    receiving_capacity: int
    receipts: tuple
    lost_contribution: float


@dataclass(frozen=True)
class Lane:
    donor: int
    receiver: int
    eta: int
    capacity: int
    unit_cost: float
    trip_cost: float


@dataclass(frozen=True)
class Risk:
    fill: float
    failure: float
    tail_level: float
    tail_weight: float
    budget: float


def replay(warehouses, lanes, flow, demand, risk, delay=0):
    """Run a daily receive-then-sell ledger, without optimizer variables."""
    opening = [w.opening for w in warehouses]
    incoming = [[0] * len(w.receipts) for w in warehouses]
    cost = 0.0
    for lane, qty in zip(lanes, flow, strict=True):
        opening[lane.donor] -= qty
        cost += lane.unit_cost * qty + (lane.trip_cost if qty else 0)
        if lane.eta + delay < len(incoming[lane.receiver]):
            incoming[lane.receiver][lane.eta + delay] += qty

    def warehouse_shortage(index, daily_demand):
        w = warehouses[index]
        units = opening[index]
        missed = 0
        for day, wanted in enumerate(daily_demand):
            arrival = w.receipts[day - delay] if day >= delay else 0
            units += arrival + incoming[index][day]
            fulfilled = min(units, wanted)
            units -= fulfilled
            missed += wanted - fulfilled
        return missed

    missed = []
    loss = []
    failures = []
    for scenario in demand:
        shortage = tuple(warehouse_shortage(index, series) for index, series in enumerate(scenario))
        missed.append(shortage)
        failures.append(any(lost > allowed_shortage(series, risk.fill)
                            for lost, series in zip(shortage, scenario, strict=True)))
        loss.append(sum(lost * w.lost_contribution for lost, w in zip(shortage, warehouses, strict=True)))
    return {'shortage': missed, 'loss': loss, 'failures': failures, 'transfer_cost': cost}


def allowed_shortage(series, fill):
    return math.floor(sum(series) * (1 - fill) + 1e-8)


def tail_mean(loss, alpha):
    """Mean of the upper empirical tail including fractions at its boundary."""
    remaining = len(loss) * (1 - alpha)
    mass = remaining
    total = 0.0
    for value in sorted(loss, reverse=True):
        used = min(remaining, 1)
        total += used * value
        remaining -= used
        if remaining <= 1e-10:
            break
    return total / mass


def objective(replay_result, risk, weight):
    loss = replay_result['loss']
    return (replay_result['transfer_cost'] +
            (1 - weight) * fmean(loss) + weight * tail_mean(loss, risk.tail_level))


def feasible(warehouses, lanes, flow, risk):
    sent = [0] * len(warehouses)
    arrived = [0] * len(warehouses)
    spend = 0
    for lane, qty in zip(lanes, flow, strict=True):
        if type(qty) is not int or qty < 0 or qty > lane.capacity:
            return False
        sent[lane.donor] += qty
        arrived[lane.receiver] += qty
        spend += qty * lane.unit_cost + (lane.trip_cost if qty else 0)
    return spend <= risk.budget + 1e-7 and all(
        s <= max(0, w.opening - w.dispatch_reserve) and a <= w.receiving_capacity
        for w, s, a in zip(warehouses, sent, arrived, strict=True))


class Matrix:
    def __init__(self):
        self.cost = []
        self.limit = []
        self.integer = []
        self.ri = []
        self.ci = []
        self.coefficients = []
        self.rhs = []

    def var(self, cost=0., limit=np.inf, integer=False):
        index = len(self.cost)
        self.cost.append(cost)
        self.limit.append(limit)
        self.integer.append(int(integer))
        return index

    def constrain(self, terms, upper):
        for index, coefficient in terms:
            if coefficient:
                self.ri.append(len(self.rhs))
                self.ci.append(index)
                self.coefficients.append(coefficient)
        self.rhs.append(upper)

    def solve(self, time_limit):
        matrix = coo_matrix((self.coefficients, (self.ri, self.ci)),
                            shape=(len(self.rhs), len(self.cost))).tocsc()
        return milp(self.cost, integrality=self.integer, bounds=Bounds(0, self.limit),
                    constraints=LinearConstraint(matrix, -np.inf, self.rhs),
                    options={'time_limit': time_limit, 'mip_rel_gap': 0.0})


def optimize(warehouses, lanes, demand, risk, *, constrain_risk=True, time_limit=5.):
    """Choose dispatch quantities before observing a path. Shortage is recourse."""
    w_index = range(len(warehouses))
    scenarios = len(demand)
    weight = risk.tail_weight if constrain_risk else 0.
    matrix = Matrix()
    quantities = [matrix.var(l.unit_cost, l.capacity, True) for l in lanes]
    active = [matrix.var(l.trip_cost, 1, True) for l in lanes]
    outgoing = [[(q, 1) for q, l in zip(quantities, lanes, strict=True) if l.donor == w] for w in w_index]
    incoming = [[(q, l.eta) for q, l in zip(quantities, lanes, strict=True) if l.receiver == w] for w in w_index]
    for w, node in enumerate(warehouses):
        matrix.constrain(outgoing[w], max(0, node.opening - node.dispatch_reserve))
        matrix.constrain([(q, 1) for q, _ in incoming[w]], node.receiving_capacity)
    for q, y, lane in zip(quantities, active, lanes, strict=True):
        matrix.constrain([(q, 1), (y, -lane.capacity)], 0)
        matrix.constrain([(y, 1), (q, -1)], 0)
    matrix.constrain([(q, l.unit_cost) for q, l in zip(quantities, lanes, strict=True)] +
                     [(y, l.trip_cost) for y, l in zip(active, lanes, strict=True)], risk.budget)
    failure_flags = []
    threshold = matrix.var(weight) if weight else None
    receipts = [tuple(accumulate(w.receipts)) for w in warehouses]
    for path in demand:
        bad = matrix.var(limit=1, integer=True) if constrain_risk else None
        if bad is not None:
            failure_flags.append((bad, 1))
        weighted_loss = []
        for w, daily in enumerate(path):
            total = sum(daily)
            unit_loss = warehouses[w].lost_contribution
            lost = matrix.var((1 - weight) * unit_loss / scenarios, total)
            weighted_loss.append((lost, unit_loss))
            # Total lost sales equals the largest cumulative shortfall on a path.
            for day, cumulative in enumerate(accumulate(daily)):
                inflow = [(q, -1) for q, eta in incoming[w] if eta <= day]
                matrix.constrain([*outgoing[w], *inflow, (lost, -1)],
                                 warehouses[w].opening + receipts[w][day] - cumulative)
            if bad is not None:
                matrix.constrain([(lost, 1), (bad, -total)], allowed_shortage(daily, risk.fill))
        if threshold is not None:
            excess = matrix.var(weight / (scenarios * (1 - risk.tail_level)))
            matrix.constrain([*weighted_loss, (threshold, -1), (excess, -1)], 0)
    if constrain_risk:
        matrix.constrain(failure_flags, math.floor(risk.failure * scenarios + 1e-9))
    result = matrix.solve(time_limit)
    if result.status not in (0, 1) or result.x is None:
        return {'status': {1: 'NO_PLAN_WITHIN_TIME', 2: 'INFEASIBLE'}.get(result.status, 'SOLVER_ERROR')}
    flow = tuple(int(round(result.x[q])) for q in quantities)
    if not feasible(warehouses, lanes, flow, risk):
        return {'status': 'VERIFICATION_FAILED'}
    checked = replay(warehouses, lanes, flow, demand, risk)
    if constrain_risk and sum(checked['failures']) > math.floor(risk.failure * scenarios + 1e-9):
        return {'status': 'VERIFICATION_FAILED'}
    value = objective(checked, risk, weight)
    if not math.isclose(value, result.fun, rel_tol=1e-7, abs_tol=.001):
        return {'status': 'VERIFICATION_FAILED'}
    out = {'status': 'OPTIMAL' if result.status == 0 else 'FEASIBLE_NOT_PROVEN',
           'flow': flow, 'objective': round(value, 2)}
    gap = getattr(result, 'mip_gap', None)
    if gap is not None and math.isfinite(gap):
        out['optimality_gap'] = float(gap)
    return out
