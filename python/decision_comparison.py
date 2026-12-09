"""Decision economics for one SKU and one receiving branch over one horizon."""
from decimal import Decimal


def compare(i, solve_transfer):
    price, cost = i['price'], i['unit_cost']
    baseline_units = i['baseline_units']
    baseline = baseline_units * (price-cost)
    available = min(i['transfer_limit'], i['donor_stock'], i['transfer_capacity'])
    need = max(0, i['transfer_demand']-baseline_units)
    fixed, per_unit = i['transfer_fixed'], i['transfer_unit_cost']
    budget = i['budget']
    budget_units = (budget-fixed)//per_unit if per_unit and budget >= fixed else available
    reasons = []
    if i['arrival_days'] >= i['horizon_days']:
        reasons.append('وصول التحويل خارج فترة المقارنة')
    if fixed > budget or per_unit > 0 and budget < fixed+per_unit:
        reasons.append('ميزانية النقل لا تكفي')
    if min(available,need) <= 0:
        reasons.append('لا يوجد فائض مؤهل أو طلب إضافي قابل للتغطية')
    transfer_row = {'key':'transfer','units':baseline_units,'budget_cost':0,'net':baseline,
                    'donor_loss':0,'eligible':not reasons,'note':'، '.join(reasons)}
    if not reasons:
        product, donor, receiver = i['product'], i['donor'], i['receiver']
        cap = min(available,budget_units)
        result = solve_transfer({
            'donors':[{'warehouse':donor,'product':product,'units':cap,
                       'economics':{'available_stock':i['donor_stock'],'demand':i['donor_demand'],
                                    'margin':i['donor_margin'],'source':i['donor_source']}}],
            'receivers':[{'warehouse':receiver,'product':product,'units':need,'penalty':max(0,price-cost)}],
            'docks':[{'warehouse':receiver,'capacity':cap}],
            'lanes':[{'from':donor,'to':receiver,'capacity':cap,'fixed':fixed,'eta_days':i['arrival_days'],
                      'source':i['transport_source'],'items':[{'product':product,'cost':per_unit,'weight':1}]}],
            'strategy':'milp','backend':i['backend'],
        })
        transfer_row['certificate'] = result.get('certificate')
        qty = sum(move['units'] for move in result.get('moves',[]))
        if not result.get('verification',{}).get('feasible'):
            transfer_row.update(eligible=False,note='لم ينجح التحقق من خطة التحويل')
        elif not qty:
            transfer_row.update(note='اختار المحلل صفراً من الوحدات ضمن القيود والكلف الحالية')
        else:
            donor_loss = Decimal(str(result['donor_lost_contribution']))
            cash = fixed+qty*per_unit
            transfer_row.update(units=baseline_units+qty,budget_cost=cash,donor_loss=donor_loss,
                                net=baseline+qty*(price-cost)-cash-donor_loss,
                                note='متحقق ضمن النموذج · '+result['status'])
    gifts = i['offer_gifts']
    offer_units = min(i['offer_demand'], max(0,i['recipient_stock']-gifts))
    activation_gift_cost = i['activation']+gifts*cost
    discount = Decimal(i['discount_pct']) * price / 100
    offer_cost = activation_gift_cost + offer_units*discount
    offer_reasons = []
    if offer_units <= 0:
        offer_reasons.append('المخزون بعد الهدايا أو الطلب لا يكفي للبيع')
    if offer_cost > budget:
        offer_reasons.append('الخصم والهدايا والتفعيل تتجاوز ميزانية التدخل')
    rows = [
        {'key':'stay','units':baseline_units,'budget_cost':0,'net':baseline,
         'donor_loss':0,'eligible':True,'note':'خط الأساس'},
        transfer_row,
        {'key':'offer','units':offer_units,'budget_cost':offer_cost,'net':offer_units*(price-cost)-offer_cost,
         'donor_loss':0,'eligible':not offer_reasons,'note':'، '.join(offer_reasons)},
    ]
    for row in rows:
        row['delta'] = float(row['net']-baseline)
        for key in ('net','budget_cost','donor_loss'):
            row[key] = float(row[key])
    return {'status':'OK','horizon_days':i['horizon_days'], 'currency':'IQD',
            'recommendation':max((row for row in rows if row['eligible']),key=lambda row: row['delta'])['key'],
            'alternatives':rows}
