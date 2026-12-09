"""Bounded MHA Flow search. B24 replays each candidate's financial constraints."""
from collections import Counter
from contextlib import redirect_stdout
from time import monotonic
import sys

import numpy as np

from commercial_portfolio import evaluate_selection, present_selection


class SearchDeadline(Exception):
    pass


def search_portfolio(spec):
    deadline = monotonic() + spec.get('time_limit',4)
    # The library can print during import and optimization. Preserve worker JSON on stdout.
    with redirect_stdout(sys.stderr):
        try:
            from mha_toolbox.algorithms.pso import ParticleSwarmOptimization
            from mha_toolbox.algorithms.gwo import GreyWolfOptimizer
        except ImportError as exc:
            raise ValueError('ثبّت requirements-mha.txt على خادم سيزار لتشغيل البحث.') from exc

    actions, resources = spec['actions'], spec['resources']
    best = []
    best_result = evaluate_selection(spec, best)
    best_rank = (best_result[-1],0)
    evaluations = 0

    def objective(vector):
        nonlocal best, best_result, best_rank, evaluations
        if monotonic() >= deadline:
            raise SearchDeadline
        evaluations += 1
        chosen, groups, used, spent = [], set(), Counter(), 0
        for index in np.argsort(-vector,kind='stable'):
            if vector[index]<.5:
                break
            action = actions[index]
            if (action['group'] in groups or spent+action['cost']>spec['budget']
                    or any(used[k]+n>resources[k]['capacity'] for k,n in action['use'].items())):
                continue
            chosen.append(action)
            spent += action['cost']
            groups.add(action['group'])
            used.update(action['use'])
        evaluated = evaluate_selection(spec, chosen)
        if evaluated is None:
            return 1.
        rank = (evaluated[-1],-len(chosen))
        if rank > best_rank:
            best, best_result, best_rank = chosen, evaluated, rank
        return -(evaluated[-1]*(len(actions)+1)-len(chosen))

    optimizer = ParticleSwarmOptimization if spec['solver']=='mha_pso' else GreyWolfOptimizer
    previous_rng = np.random.get_state()
    timed_out = False
    try:
        np.random.seed(311)
        runner = optimizer(population_size=20,max_iterations=28,verbose=False)
        # The package's BaseOptimizer defaults custom-objective dimensions to 10
        # unless the initialized trailing-underscore attributes are populated.
        runner.dimensions_ = len(actions)
        runner.lower_bound_ = np.zeros(len(actions))
        runner.upper_bound_ = np.ones(len(actions))
        with redirect_stdout(sys.stderr):
            runner.optimize(objective_function=objective)
    except SearchDeadline:
        timed_out = True
    finally:
        np.random.set_state(previous_rng)
    checked = evaluate_selection(spec, best)
    if checked is None or checked != best_result:
        return {'status':'VERIFICATION_FAILED'}
    return {**present_selection(spec,best,checked,'FEASIBLE_SEARCH'),
            'search':{'evaluations':evaluations,'seed':311,'timed_out':timed_out}}
