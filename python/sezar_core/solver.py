"""Sparse minimization with verified incumbents and a HiGHS lower bound."""
import math
from array import array
from time import perf_counter

import numpy as np
from scipy.optimize import Bounds, LinearConstraint, milp
from scipy.sparse import coo_matrix

MAX_VARIABLES = 200_000
MAX_CONSTRAINTS = 400_000
MAX_ENTRIES = 4_000_000
INTEGRALITY_TOL = 1e-6
ABS_TOL = 1e-6
REL_TOL = 1e-9


def tolerance(*values):
    return max(ABS_TOL, REL_TOL * max((1., *(abs(v) for v in values if v is not None and math.isfinite(v)))))


def within(value, lower, upper):
    low_scale = np.where(np.isfinite(lower), np.maximum(1., np.abs(lower)), 1.)
    high_scale = np.where(np.isfinite(upper), np.maximum(1., np.abs(upper)), 1.)
    return not (np.any(value < lower-np.maximum(ABS_TOL, REL_TOL*low_scale))
                or np.any(value > upper+np.maximum(ABS_TOL, REL_TOL*high_scale)))


class Model:
    """Triplet storage is proportional to populated coefficients."""

    def __init__(self):
        self.cost = array('d')
        self.lb = array('d')
        self.ub = array('d')
        self.integer = array('B')
        self.row_lower = array('d')
        self.row_upper = array('d')
        self.ri = array('i')
        self.ci = array('i')
        self.data = array('d')

    def var(self, cost=0., *, lower=0., upper=math.inf, integer=False):
        if len(self.cost) >= MAX_VARIABLES or not math.isfinite(cost) or not math.isfinite(lower) or not lower <= upper:
            raise ValueError('تعريف متغير خارج حدود المحلل')
        index = len(self.cost)
        self.cost.append(cost)
        self.lb.append(lower)
        self.ub.append(upper)
        self.integer.append(int(integer))
        return index

    def row(self, terms, *, lower=-math.inf, upper=math.inf):
        if len(self.row_lower) >= MAX_CONSTRAINTS or not lower <= upper or lower == math.inf or upper == -math.inf:
            raise ValueError('تعريف قيد خارج حدود المحلل')
        index = len(self.row_lower)
        for column, value in terms:
            if not 0 <= column < len(self.cost) or not math.isfinite(value):
                raise ValueError('معامل قيد غير صالح')
            if value:
                if len(self.data) >= MAX_ENTRIES:
                    raise ValueError('عدد المعاملات يتجاوز حد المحلل')
                self.ri.append(index)
                self.ci.append(column)
                self.data.append(value)
        self.row_lower.append(lower)
        self.row_upper.append(upper)

    def dimensions(self):
        return {'variables': len(self.cost), 'constraints': len(self.row_lower),
                'nonzero_entries': len(self.data)}

    def matrix(self):
        return coo_matrix((np.asarray(self.data), (np.asarray(self.ri), np.asarray(self.ci))),
                          shape=(len(self.row_lower), len(self.cost))).tocsc()

    def _verified(self, candidate, matrix, *, relaxation=False):
        if candidate is None:
            return None
        x = np.asarray(candidate, dtype=float).copy()
        if x.shape != (len(self.cost),) or not np.isfinite(x).all():
            return None
        integer = np.zeros(len(self.integer),dtype=bool) if relaxation else np.asarray(self.integer,dtype=bool)
        rounded = np.rint(x[integer])
        if np.any(np.abs(rounded - x[integer]) > INTEGRALITY_TOL):
            return None
        x[integer] = rounded
        actual = matrix @ x
        if (np.any(x[integer] < np.ceil(np.asarray(self.lb)[integer] - INTEGRALITY_TOL))
                or np.any(x[integer] > np.floor(np.asarray(self.ub)[integer] + INTEGRALITY_TOL))
                or not np.isfinite(actual).all()
                or not within(x,np.asarray(self.lb),np.asarray(self.ub))
                or not within(actual,np.asarray(self.row_lower),np.asarray(self.row_upper))):
            return None
        value = math.fsum(c*v for c,v in zip(self.cost, x, strict=True))
        return (value, x) if math.isfinite(value) else None

    def solve(self, time_limit=5., *, incumbent=None, relaxation=False, node_limit=None, backend="highs"):
        if not math.isfinite(time_limit) or not .001 <= time_limit <= 180 or not len(self.cost):
            raise ValueError('مدة الحل أو حجم النموذج خارج النطاق')
        stage = perf_counter()
        matrix = self.matrix()
        matrix_s = perf_counter() - stage
        stage = perf_counter()
        fallback = self._verified(incumbent, matrix)
        cost = np.asarray(self.cost)
        verify_before = perf_counter() - stage
        start = perf_counter()
        options={'time_limit':time_limit,'mip_rel_gap':0.0}
        if node_limit is not None:
            options['node_limit']=node_limit
        if backend == "gurobi":
            from .gurobi_backend import solve_gurobi
            raw = solve_gurobi(cost, matrix, np.asarray(self.lb), np.asarray(self.ub),
                               np.asarray(self.row_lower), np.asarray(self.row_upper),
                               np.zeros(len(cost),dtype=bool) if relaxation else np.asarray(self.integer,dtype=bool),
                               time_limit, None if fallback is None else fallback[1], node_limit)
        elif backend == "highs":
            raw = milp(cost, integrality=None if relaxation else np.asarray(self.integer),
                       bounds=Bounds(np.asarray(self.lb), np.asarray(self.ub)),
                       constraints=LinearConstraint(matrix, np.asarray(self.row_lower), np.asarray(self.row_upper)),
                       options=options)
        else:
            raise ValueError('المحلّل غير مدعوم')
        runtime = perf_counter() - start
        stage = perf_counter()
        candidate = self._verified(getattr(raw, 'x', None), matrix, relaxation=relaxation)
        chosen = min((x for x in (candidate, fallback) if x is not None), key=lambda pair: pair[0], default=None)
        bound = getattr(raw, 'mip_dual_bound', None)
        bound = float(bound) if bound is not None and math.isfinite(bound) else None
        native_bound = bound
        bound_source = backend.upper() if bound is not None else None
        if bound is None and raw.status == 1:
            box_terms = [c * (lb if c > 0 else ub) for c,lb,ub in zip(self.cost,self.lb,self.ub,strict=True) if c]
            if all(math.isfinite(t) for t in box_terms):
                bound = math.fsum(box_terms)
                bound_source = 'VARIABLE_BOUNDS'
        reported_gap = getattr(raw, 'mip_gap', None)
        reported_gap = float(reported_gap) if reported_gap is not None and math.isfinite(reported_gap) else None
        timed_out = raw.status == 1 and 'time limit' in getattr(raw, 'message', '').lower()
        status = {0:'VERIFICATION_FAILED', 1:'STOPPED_NO_SOLUTION', 2:'INFEASIBLE',
                  3:'UNBOUNDED'}.get(raw.status, 'SOLVER_ERROR')
        value, x = chosen if chosen else (None, None)
        if raw.status == 0 and candidate is not None and (
                fallback is None or fallback[0] >= candidate[0] - tolerance(candidate[0],fallback[0])):
            # For a pure LP SciPy may omit mip_dual_bound; solved status proves the bound.
            if bound is None:
                bound = candidate[0]
                bound_source = 'SOLVER_PROVEN'
            if abs(candidate[0] - bound) <= tolerance(candidate[0],bound):
                status = 'OPTIMAL'
        elif raw.status == 1 and x is not None:
            status = 'TIME_LIMIT_BEST_FOUND' if timed_out else 'STOPPED_BEST_FOUND'
        if value is not None and bound is not None and bound > value + tolerance(value,bound):
            status = 'VERIFICATION_FAILED'
        if status in ('VERIFICATION_FAILED', 'INFEASIBLE', 'UNBOUNDED', 'SOLVER_ERROR'):
            value, x = None, None
        gap = (max(0., value-bound) / max(abs(value), 1e-10)
               if value is not None and bound is not None else None)
        return {'status': status, 'backend':backend, 'solver_status': getattr(raw,'native_status',raw.status), 'objective': value, 'dual_bound': bound,
                'gap': gap, 'mip_dual_bound': native_bound, 'bound_source': bound_source, 'mip_gap': reported_gap, 'node_count': getattr(raw, 'mip_node_count', None),
                'timed_out': timed_out, 'warm_start_used': False,
                'warm_start_supported': backend == 'gurobi',
                'warm_start_submitted': getattr(raw,'warm_start_submitted',False), 'runtime_s': runtime,
                'timing': {'matrix_s':matrix_s,'solve_s':runtime,
                           'verify_s':verify_before+perf_counter()-stage}, 'dimensions': self.dimensions(),
                'x': x}
