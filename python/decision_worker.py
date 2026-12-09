"""Bounded JSON contract between the Next.js server and the original SDK."""
from datetime import date, timedelta
import json
import math
import sys

import numpy as np

from sezar_core import forecast, optimise_price, solve_transfers
from sezar_core.expiry import evaluate
from decision_comparison import compare
from commercial_portfolio import solve_portfolio
from portfolio_batch import SOLVERS, compare_solvers

VERSION = 'sezar_core/0.1.0'


def require(condition, message):
    if not condition:
        raise ValueError(message)


def mapping(value, name):
    require(type(value) is dict, f'بيانات {name} يجب أن تكون كائن JSON')
    return value


def label(value, name):
    require(isinstance(value, str) and 0 < len(value.strip()) <= 100
            and all(ord(c) >= 32 for c in value), f'أدخل {name} بطول صالح')
    return value.strip()


def bounded(value, name, low, high, integer=False):
    require(type(value) in ((int,) if integer else (int,float))
            and low <= value <= high and math.isfinite(value), f'راجع قيمة {name} بين {low} و{high}')
    return value


def day(value, name):
    require(isinstance(value,str) and len(value)==10, f'أدخل {name} بصيغة YYYY-MM-DD')
    try:
        parsed=date.fromisoformat(value)
    except ValueError:
        raise ValueError(f'أدخل تاريخاً صالحاً لحقل {name}') from None
    require(parsed.isoformat()==value,f'أدخل {name} بصيغة YYYY-MM-DD')
    return value


def records(value, name, maximum, minimum=1):
    require(isinstance(value,list) and minimum <= len(value) <= maximum, f'أدخل من {minimum} إلى {maximum} سجلاً في {name}')
    return [mapping(row,name) for row in value]


def unique(table, key, value):
    require(key not in table, 'يوجد معرّف مكرر في سجلات السيناريو')
    table[key] = value


def transfer(values):
    donors, needs, dock = {}, {}, {}
    warehouses = {}
    economics, references = {}, {}
    for row in records(values.get('donors'), 'فوائض المخازن', 32):
        key=(label(row.get('warehouse'),'مخزن المانح'),label(row.get('product'),'الصنف'))
        unique(donors,key,bounded(row.get('units'),'الفائض القابل للتحويل',0,10**6,True))
        if 'economics' in row:
            inputs = mapping(row['economics'], 'أثر التحويل على المانح')
            stock = bounded(inputs.get('available_stock'),'رصيد المانح المتاح في الفترة',donors[key],10**7,True)
            demand = bounded(inputs.get('demand'),'طلب المانح في الفترة',0,10**7,True)
            margin = bounded(inputs.get('margin'),'هامش مساهمة الوحدة لدى المانح',0,10**8)
            economics[key] = (max(0, stock-demand), margin)
            references[key] = label(inputs.get('source'),'مرجع تقدير المانح')
    for row in records(values.get('receivers'), 'حاجات الاستقبال', 32):
        key=(label(row.get('warehouse'),'مخزن الاستقبال'),label(row.get('product'),'الصنف'))
        unique(needs,key,(bounded(row.get('units'),'الطلب غير المغطى',0,10**6,True),
                          bounded(row.get('penalty'),'كلفة نقص الوحدة',0,10**8)))
    for row in records(values.get('docks'), 'سعات الاستقبال', 12):
        unique(dock,label(row.get('warehouse'),'مخزن الاستقبال'),bounded(row.get('capacity'),'سعة الاستقبال',0,10**7,True))
    require(all(w in dock for w,p in needs),'أضف سعة استقبال لكل مخزن مستقبِل')
    lanes=[]
    for row in records(values.get('lanes'), 'المسارات', 16):
        giver=label(row.get('from'),'المانح')
        receiver=label(row.get('to'),'المستقبِل')
        unique(warehouses,(giver,receiver),True)
        weights, unit_costs = {}, {}
        for sku in records(row.get('items'),'أصناف المسار',12):
            product=label(sku.get('product'),'صنف المسار')
            require((giver,product) in donors and (receiver,product) in needs,
                    'يجب تسجيل فائض المانح وحاجة المستقبِل لكل صنف في المسار')
            unique(weights,product,bounded(sku.get('weight'),'وزن الوحدة',1,10**4,True))
            unit_costs[product]=bounded(sku.get('cost'),'كلفة نقل الوحدة',0,10**8)
        lanes.append({'from':giver,'to':receiver,
                      'capacity':bounded(row.get('capacity'),'سعة الرحلة',0,10**7,True),
                      'fixed':bounded(row.get('fixed'),'كلفة الرحلة الثابتة',0,10**9),
                      'eta_days':bounded(row.get('eta_days'),'زمن الوصول',0,365,True),
                      'source':label(row.get('source'),'مرجع كلفة المسار'),
                      'weights':weights,'unit_costs':unit_costs})
    strategy=values.get('strategy','milp')
    require(strategy in ('milp','wide_search'),'اختر أسلوب الحل المدعوم')
    backend=values.get('backend','highs')
    require(backend in ('highs','gurobi'),'اختر محللاً مدعوماً')
    timing={}
    def progress(candidate):
        if candidate.get('verification', {}).get('feasible'):
            snapshot = {key:candidate.get(key) for key in ('total_cost','moves')}
            snapshot['iterations'] = candidate.get('certificate', {}).get('iterations', 0)
            print(json.dumps(snapshot, ensure_ascii=True, default=json_scalar), file=sys.stderr, flush=True)
    result=solve_transfers(donors,needs,dock,lanes,strategy=strategy,
                           seed=311,iterations=8,time_limit=3,timing=timing,
                           checkpoint=progress if "--progress" in sys.argv and strategy=="wide_search" else None,
                           donor_economics=economics,backend=backend)
    if donors.keys() - economics.keys():
        result['donors_without_economics'] = [
            {'warehouse': warehouse, 'product': product}
            for warehouse, product in sorted(donors.keys() - economics.keys())
        ]
    for impact in result.get('donor_impact', []):
        impact['source'] = references[(impact['warehouse'],impact['product'])]
    return result


def expiry(values):
    end=day(values.get('horizon_end'),'نهاية الأفق')
    as_of=day(values.get('as_of'),'تاريخ الرصيد')
    require(as_of <= end,'نهاية الأفق تسبق تاريخ الرصيد')
    available=bounded(values.get('available'),'الرصيد المتاح',0,10**7,True)
    shelf_days=bounded(values.get('min_shelf_days',0),'الصلاحية المتبقية المطلوبة',0,365,True)
    require(date.fromisoformat(end).year <= 9998,'سنة نهاية الأفق خارج النطاق')
    cutoff=(date.fromisoformat(end)+timedelta(days=shelf_days)).isoformat()
    lots, inbound = {}, {}
    for row in records(values.get('lots'),'الدفعات',100,0):
        code=label(row.get('code'),'رمز الدفعة')
        expires=row.get('expiry') or None
        unique(lots,code,{'id':code,'code':code,'available':bounded(row.get('units'),'وحدات الدفعة',0,10**7,True),
                          'expiry':day(expires,'صلاحية الدفعة') if expires else None})
    require(sum(x['available'] for x in lots.values()) == available,
            'يجب أن يطابق مجموع وحدات الدفعات الرصيد المتاح بعد الحجز')
    for row in records(values.get('inbound',[]),'الوارد المؤكد',100,0):
        reference=label(row.get('reference'),'مرجع الوارد')
        eta=day(row.get('expected_on'),'تاريخ الوصول')
        expires=row.get('expiry_on') or None
        unique(inbound,reference,{
          'reference':reference,'expected_on':eta,'bucket':'confirmed',
          'remaining':bounded(row.get('units'),'وحدات الوارد',0,10**7,True),
          'expiry_on':day(expires,'صلاحية الوارد') if expires else None})
    # The SDK uses one cutoff for ETA and expiry. Filter ETA by the original
    # horizon before applying any additional remaining-life requirement.
    confirmed=[x for x in inbound.values() if as_of <= x['expected_on'] <= end]
    out=evaluate({'available':available,'lots':list(lots.values()),'inbound':confirmed},
                 cutoff,{'perishable':True})
    out.update(status=out['expiry_status'], expiry_cutoff=cutoff,
               eligible_inbound=sum(row['remaining'] for row in out['receipts']),
               outside_window_inbound=len(inbound)-len(confirmed))
    return out


def demand(values):
    start=date.fromisoformat(day(values.get('start'),'بداية سجل الطلب'))
    raw=values.get('history')
    require(isinstance(raw,list) and 1<=len(raw)<=730,'أدخل حتى 730 قيمة يومية')
    history=np.array([np.nan if n is None else bounded(n,'الطلب اليومي',0,10**7,True) for n in raw],
                     dtype='float32')[:,None]
    horizon=bounded(values.get('horizon',14),'أفق التوقع',1,28,True)
    require(start.year<=9997,'سنة البداية خارج النطاق')
    result=forecast(history,start,horizon=horizon,scenario_count=100,seed=31102)
    if result['status']!='OK':
        return {'status':result['status'],'reason':result.get('reason','HISTORY_INCOMPLETE'),
                'observed_days':int(np.isfinite(history).sum())}
    return {'status':result['status'],'formula':result['formula'],'model_used':result['model_used'],
            'validation':result['validation'],'seed':result['seed'],
            'first_forecast_day':(start+timedelta(days=len(raw))).isoformat(),
            'levels':list(result['quantile_levels']),'daily':result['quantiles'][:,:,0].T.tolist()}


def pricing(values):
    arguments={'price':('السعر الحالي',1,10**8),'base_units':('الحجم الأساس',0,10**7),
               'elasticity':('المرونة المفترضة',-10,-.0001),'unit_cost':('كلفة الوحدة',0,10**8),
               'floor_margin':('حد الهامش',0,.99),'max_move':('أقصى تغير',0,.9)}
    inputs={k:bounded(values.get(k),name,low,high) for k,(name,low,high) in arguments.items()}
    stock=values.get('stock_cap')
    if stock is not None:
        inputs['stock_cap']=bounded(stock,'كمية المخزون',0,10**7,True)
    return optimise_price(**inputs)


def comparison(values):
    fields = {
        'horizon_days': (1,365,'الفترة'), 'baseline_units': (0,10**6,'وحدات الأساس'),
        'price': (0,10**8,'سعر الوحدة'), 'unit_cost': (0,10**8,'كلفة الوحدة'),
        'recipient_stock': (0,10**6,'مخزون المستقبِل'), 'budget': (0,10**9,'الميزانية'),
        'donor_stock': (0,10**6,'رصيد المانح'), 'donor_demand': (0,10**6,'طلب المانح'),
        'donor_margin': (0,10**8,'هامش المانح'), 'transfer_limit': (0,10**6,'سقف التحويل'),
        'transfer_capacity': (0,10**6,'سعة النقل والاستقبال'), 'arrival_days': (0,365,'أيام الوصول'),
        'transfer_fixed': (0,10**9,'كلفة الرحلة'), 'transfer_unit_cost': (0,10**8,'كلفة نقل الوحدة'),
        'transfer_demand': (0,10**6,'الطلب عند التحويل'), 'offer_demand': (0,10**6,'الطلب مع العرض'),
        'discount_pct': (0,100,'نسبة الخصم'), 'offer_gifts': (0,10**6,'وحدات الهدايا'),
        'activation': (0,10**9,'كلفة التفعيل'),
    }
    inputs = {key:bounded(values.get(key),name,lo,hi,True) for key,(lo,hi,name) in fields.items()}
    for key,name in [('product','الصنف'),('donor','الفرع المانح'),('receiver','الفرع المستقبِل'),
                     ('donor_source','مرجع بيانات المانح'),('transport_source','مرجع كلفة النقل')]:
        inputs[key] = label(values.get(key),name)
    require(inputs['donor'] != inputs['receiver'],'اختر فرعين مختلفين.')
    require(inputs['baseline_units'] <= inputs['recipient_stock'],'رصيد المستقبِل يجب أن يغطي وحدات خط الأساس.')
    require(inputs['transfer_demand'] >= inputs['baseline_units'],'طلب سيناريو التحويل يجب ألا يقل عن وحدات الأساس.')
    inputs['backend'] = values.get('backend','highs')
    require(inputs['backend'] in ('highs','gurobi'),'اختر محللاً مدعوماً')
    return compare(inputs, transfer)


def portfolio_spec(values):
    read_int = lambda row,key,lo,hi: bounded(row.get(key),key,lo,hi,True)
    budget = read_int(values,'budget',0,10**9)
    period_days = read_int(values,'period_days',1,365)
    objective = values.get('objective','base')
    solver = values.get('solver','highs')
    require(objective in ('base','worst_case','expected'),'اختر هدفاً مدعوماً لتوزيع الميزانية.')
    require(solver in SOLVERS,'اختر محللاً مدعوماً.')
    resources = {}
    for row in records(values.get('resources'),'الموارد',40):
        key = label(row.get('id'),'معرّف المورد')
        cap = read_int(row,'capacity',0,10**6)
        free = read_int({'free':row.get('free',cap)},'free',0,cap)
        margin = read_int({'margin':row.get('margin',0)},'margin',0,10**7)
        unique(resources,key,{'capacity':cap,'free':free,'margin':margin,
                              'source':label(row.get('source'),'مرجع المورد')})
    actions = {}
    for row in records(values.get('actions'),'البدائل',50):
        key = label(row.get('id'),'معرّف الإجراء')
        kind = row.get('kind')
        require(kind in ('offer','transfer'),'نوع الإجراء يجب أن يكون عرضاً أو تحويلاً.')
        base = read_int(row,'base',-10**9,10**9)
        low = read_int(row,'low',-10**9,base)
        high = read_int(row,'high',base,10**9)
        use = mapping(row.get('use'),'استهلاك الموارد')
        require(bool(use) and use.keys() <= resources.keys(),'كل إجراء يحتاج مورداً معرّفاً واحداً على الأقل.')
        counts = {name: bounded(n,'استهلاك المورد',1,10**6,True) for name,n in use.items()}
        unique(actions,key,{'id':key,'kind':kind,'group':label(row.get('group',key),'مجموعة التعارض'),
                            'base':base,'low':low,'high':high,'cost':read_int(row,'cost',0,10**9),
                            'use':counts,'source':label(row.get('source'),'مرجع الإجراء')})
    probabilities = values.get('probabilities')
    if probabilities is not None or objective == 'expected':
        probabilities = mapping(probabilities,'احتمالات السيناريوهات')
        require(set(probabilities)=={'low','base','high'},'أدخل احتمالات الحالات الثلاث.')
        probabilities = {key:bounded(n,'الاحتمال المئوي',0,100,True) for key,n in probabilities.items()}
        require(sum(probabilities.values()) == 100,'مجموع احتمالات السيناريوهات يجب أن يكون 100%.')
    risk_limit = values.get('risk_limit')
    if risk_limit is not None:
        risk_limit = bounded(risk_limit,'حد الخسارة في السيناريو المنخفض',0,10**9,True)
    budgets = values.get('compare_budgets',[])
    require(isinstance(budgets,list) and len(budgets)<=3,'أدخل حتى ثلاثة مستويات إضافية للميزانية.')
    budgets = sorted({bounded(n,'ميزانية المقارنة',0,10**9,True) for n in budgets}-{budget})
    spec = {'budget':budget,'period_days':period_days,'solver':solver,'objective':objective,
            'resources':resources,'actions':list(actions.values()),'probabilities':probabilities,'risk_limit':risk_limit,
            'time_limit':2.5 if budgets else 4}
    return spec,budgets


def portfolio(values):
    spec,budgets = portfolio_spec(values)
    budget = spec['budget']
    primary = solve_portfolio(spec)
    if budgets:
        rows = []
        for level in sorted([budget,*budgets]):
            result = primary if level==budget else solve_portfolio({**spec,'budget':level})
            rows.append({key:result[key] for key in
                         ('budget','status','termination','spend','selected','net_scenarios','expected_net')
                         if key in result})
        primary['budget_comparison'] = rows
    return primary


def portfolio_batch(values):
    solvers = values.get('solvers')
    require(isinstance(solvers,list) and 2<=len(solvers)<=4 and
            all(isinstance(key,str) and key in SOLVERS for key in solvers) and
            len(set(solvers))==len(solvers),'اختر محللين مختلفين على الأقل.')
    spec,_ = portfolio_spec(values)
    return compare_solvers(spec, solvers)


OPERATIONS = {'transfer':transfer,'expiry':expiry,'demand':demand,'pricing':pricing,'comparison':comparison,'portfolio':portfolio,'portfolio_batch':portfolio_batch}


def calculate(payload):
    request=mapping(payload,'الطلب')
    mode=request.get('input_mode')
    require(mode in ('manual','example'),'حدد نوع المدخلات')
    operation=request.get('operation')
    require(isinstance(operation,str) and operation in OPERATIONS,'عملية حساب غير متاحة')
    result=OPERATIONS[operation](mapping(request.get('input'),'المدخلات'))
    return {'operation':operation,'engine':VERSION,'input_mode':mode,'read_only':True,
            'data_reference':label(request.get('reference'),'مرجع بيانات السيناريو'),
            'result':result}


def json_scalar(value):
    if isinstance(value,np.generic):
        return value.item()
    raise TypeError(type(value).__name__)


def main():
    try:
        request=json.loads(sys.stdin.read(65537),parse_constant=lambda _: None)
        response={'ok':True,'value':calculate(request)}
        message=json.dumps(response,allow_nan=False,default=json_scalar,ensure_ascii=True)
    except (ValueError,KeyError) as exc:
        reason=str(exc) if isinstance(exc,ValueError) and not isinstance(exc,json.JSONDecodeError) else 'تحقق من صيغة مدخلات الحساب'
        message=json.dumps({'ok':False,'error':reason},ensure_ascii=True)
    print(message)


if __name__=='__main__':
    main()
