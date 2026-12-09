"""Select priced commercial actions over shared resources and one IQD budget."""
from collections import Counter
from decimal import Decimal


def solve_portfolio(spec):
    if spec['solver'] in ('mha_pso','mha_gwo'):
        from portfolio_mha import search_portfolio
        return search_portfolio(spec)
    try:
        import pyomo.environ as pyo
        from pyomo.opt import TerminationCondition
    except ImportError as exc:
        raise ValueError('ثبّت متطلبات Pyomo الاختيارية على خادم سيزار.') from exc

    actions, resources = spec['actions'], spec['resources']
    budget = spec['budget']
    solver_name = 'appsi_highs' if spec['solver']=='highs' else 'gurobi_direct'
    solver = pyo.SolverFactory(solver_name)
    if not solver.available(exception_flag=False):
        raise ValueError('المحلّل المحدد غير متاح. تحقق من تثبيت HiGHS أو Gurobi وترخيصه.')
    if spec['solver']=='highs':
        solver.options['time_limit'] = spec.get('time_limit',4)
        solver.options['threads'] = 1
        solver.options['mip_rel_gap'] = 0
    else:
        solver.options['TimeLimit'] = spec.get('time_limit',4)
        solver.options['Threads'] = 1
        solver.options['MIPGap'] = 0

    groups = {}
    for idx, action in enumerate(actions):
        groups.setdefault(action['group'], []).append(idx)

    model = pyo.ConcreteModel()
    model.choose = pyo.Var(range(len(actions)), domain=pyo.Binary)
    model.loss = pyo.Var(resources.keys(), domain=pyo.NonNegativeReals,
        bounds=lambda _, key: (0, resources[key]['capacity']))
    model.constraints = pyo.ConstraintList()
    spend = sum(a['cost']*model.choose[idx] for idx,a in enumerate(actions))
    model.constraints.add(spend <= budget if any(a['cost'] for a in actions) else pyo.Constraint.Feasible)
    for indices in groups.values():
        model.constraints.add(sum(model.choose[idx] for idx in indices)<=1)
    for key, resource in resources.items():
        terms = [a['use'][key]*model.choose[idx] for idx,a in enumerate(actions) if a['use'].get(key)]
        if terms:
            used = sum(terms)
            model.constraints.add(used <= resource['capacity'])
            model.constraints.add(model.loss[key] >= used-resource['free'])
        else:
            model.loss[key].fix(0)
    donor_cost = sum(resources[key]['margin']*model.loss[key] for key in resources)
    scenarios = ('base','low','high')
    net_projection = {scenario:sum((a[scenario]-a['cost'])*model.choose[idx]
                        for idx,a in enumerate(actions))-donor_cost for scenario in scenarios}
    probabilities = spec.get('probabilities')
    risk_limit = spec.get('risk_limit')
    if risk_limit is not None:
        model.constraints.add(net_projection['low'] >= -risk_limit)
    if spec['objective']=='worst_case':
        model.floor = pyo.Var(domain=pyo.Reals)
        for net in net_projection.values():
            model.constraints.add(model.floor <= net)
        score = model.floor
    elif spec['objective']=='expected':
        score = sum(probabilities[key]*net_projection[key] for key in scenarios)
    else:
        score = net_projection['base']
    # Lexicographic tie-break: one IQD of improvement dominates all extra actions.
    weight = len(actions)+1
    model.objective = pyo.Objective(expr=weight*score-sum(model.choose[i] for i in range(len(actions))),
                                    sense=pyo.maximize)

    header = {'period_days':spec['period_days'],'solver':spec['solver'],'budget':budget,
              'objective_mode':spec['objective'],'risk_limit':risk_limit,'probabilities':probabilities}
    try:
        result = solver.solve(model, load_solutions=False)
        condition = result.solver.termination_condition
        if condition != TerminationCondition.optimal:
            return {**header,'status':'NO_PROVEN_PLAN','termination':str(condition)}
        model.solutions.load_from(result)
    except Exception as exc:
        raise ValueError('تعذر تشغيل محلّل المحفظة. تحقق من الاعتماديات والترخيص.') from exc

    chosen = []
    for idx,a in enumerate(actions):
        v = pyo.value(model.choose[idx],exception=False)
        if v is None or min(abs(v),abs(1-v))>1e-6:
            return {**header,'status':'VERIFICATION_FAILED'}
        if v>.5:
            chosen.append(a)
    evaluated = evaluate_selection(spec, chosen)
    if evaluated is None:
        return {**header,'status':'VERIFICATION_FAILED'}
    usage, spent, resource_rows, lost, values, weighted, expected = evaluated
    observed = pyo.value(model.objective,exception=False)
    if observed is None or abs(Decimal(str(observed))-(weight*expected-len(chosen)))>Decimal('.5'):
        return {**header,'status':'VERIFICATION_FAILED'}
    return present_selection(spec, chosen, evaluated, 'OPTIMAL')


def evaluate_selection(spec, chosen):
    resources = spec['resources']
    usage = Counter()
    for action in chosen:
        usage.update(action['use'])
    spent = sum(a['cost'] for a in chosen)
    if (spent>spec['budget'] or len({a['group'] for a in chosen})!=len(chosen)
            or any(usage[key]>r['capacity'] for key,r in resources.items())):
        return None
    resource_rows = [{'id':key,'used':usage[key],'capacity':r['capacity'],
                      'lost_units':max(0,usage[key]-r['free']) if r['margin'] else 0,
                      'lost_contribution':max(0,usage[key]-r['free'])*r['margin'],
                      'source':r['source']} for key,r in resources.items()]
    lost = sum(r['lost_contribution'] for r in resource_rows)
    values = {key:sum(a[key] for a in chosen)-spent-lost for key in ('low','base','high')}
    probabilities, risk_limit = spec.get('probabilities'), spec.get('risk_limit')
    weighted = sum(probabilities[key]*values[key] for key in values) if probabilities else None
    if risk_limit is not None and values['low'] < -risk_limit:
        return None
    score = {'worst_case':min(values.values()),'base':values['base'],'expected':weighted}[spec['objective']]
    return usage, spent, resource_rows, lost, values, weighted, score


def present_selection(spec, chosen, evaluated, status):
    actions, resources, budget = spec['actions'], spec['resources'], spec['budget']
    usage, spent, resource_rows, lost, values, weighted, _ = evaluated
    header = {'period_days':spec['period_days'],'solver':spec['solver'],'budget':budget,
              'objective_mode':spec['objective'],'risk_limit':spec.get('risk_limit'),
              'probabilities':spec.get('probabilities')}
    selected = {a['id'] for a in chosen}
    used_groups = {a['group'] for a in chosen}
    action_rows = []
    for action in actions:
        conflicts = []
        if action['id'] not in selected:
            if action['group'] in used_groups:
                conflicts.append('اختير بديل آخر من المجموعة')
            if spent+action['cost'] > budget:
                conflicts.append('يتجاوز الميزانية عند إضافته للخطة')
            saturated = [key for key, amount in action['use'].items()
                         if usage[key]+amount > resources[key]['capacity']]
            if saturated:
                conflicts.append('يتجاوز سقف: '+ '، '.join(saturated))
            if not conflicts:
                conflicts.append('لم يُختَر في الخطة المعروضة')
        action_rows.append({'id':action['id'],'kind':action['kind'],'cost':action['cost'],
                            'gross_base':action['base'],'source':action['source'],
                            'reason':' · '.join(conflicts)})
    return {**header,'status':status,'spend':spent,'net_scenarios':values,'donor_loss':lost,
            'selected':[a['id'] for a in chosen],'actions':action_rows,'resources':resource_rows,
            'expected_net':weighted/100 if weighted is not None else None}
