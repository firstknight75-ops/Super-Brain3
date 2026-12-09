"""Optional Gurobi adapter for the existing sparse MILP representation."""
from types import SimpleNamespace

import numpy as np


def solve_gurobi(cost, matrix, lower, upper, row_lower, row_upper, integer,
                 time_limit, start=None, node_limit=None):
    try:
        import gurobipy as gp
    except ImportError as exc:
        raise ValueError('Gurobi غير مثبت. ثبّت الاعتماد الاختياري أو اختر المحلّل الافتراضي.') from exc

    try:
        with gp.Env(empty=True) as env:
            env.setParam('OutputFlag',0)
            env.start()
            with gp.Model(env=env) as model:
                model.Params.Threads = 1
                model.Params.TimeLimit = time_limit
                model.Params.MIPGap = 0
                model.Params.MIPGapAbs = 0
                model.Params.IntFeasTol = 1e-8
                if node_limit is not None:
                    model.Params.NodeLimit = node_limit
                kind = np.where(integer, gp.GRB.INTEGER, gp.GRB.CONTINUOUS)
                x = model.addMVar(len(cost), lb=lower, ub=np.where(np.isinf(upper),gp.GRB.INFINITY,upper),
                                  obj=cost, vtype=kind)
                equal = np.isfinite(row_lower) & (row_lower == row_upper)
                for mask, sense, rhs in (
                    (equal,'=',row_lower),
                    (np.isfinite(row_lower) & ~equal,'>',row_lower),
                    (np.isfinite(row_upper) & ~equal,'<',row_upper),
                ):
                    if mask.any():
                        model.addMConstr(matrix.tocsr()[mask],x,sense,rhs[mask])
                if start is not None and model.IsMIP:
                    x.Start = start
                model.optimize()
                status = {
                    gp.GRB.OPTIMAL:0, gp.GRB.TIME_LIMIT:1, gp.GRB.NODE_LIMIT:1,
                    gp.GRB.INFEASIBLE:2, gp.GRB.UNBOUNDED:3,
                }.get(model.Status,4)
                return SimpleNamespace(
                    status=status, message='time limit' if model.Status==gp.GRB.TIME_LIMIT else '',
                    x=x.X.copy() if model.SolCount else None,
                    mip_dual_bound=model.ObjBound if model.IsMIP else None,
                    mip_gap=model.MIPGap if model.IsMIP and model.SolCount else None,
                    mip_node_count=int(model.NodeCount) if model.IsMIP else None,
                    native_status=int(model.Status), warm_start_submitted=start is not None and bool(model.IsMIP),
                )
    except gp.GurobiError as exc:
        raise ValueError(f'تعذر تشغيل Gurobi (رمز {exc.errno}). تحقق من الترخيص وحدود حجم النموذج.') from exc
