"""D2 sequential cost bridge, usable independently of detector activation."""
from decimal import Decimal, InvalidOperation, localcontext

from ._validation import label, require


def amount(value, maximum, zero=True):
    raw = str(value)
    require(len(raw)<=36,'الرقم يتجاوز دقة الإدخال')
    try:
        number = Decimal(raw)
    except InvalidOperation:
        require(False,'المبلغ أو النسبة غير صالحة')
    require(number.is_finite() and (number>=0 if zero else number>0) and number<=maximum
            and number.as_tuple().exponent>=-12,'المبلغ أو النسبة خارج نطاق النموذج')
    return number


def calculate(payload):
    with localcontext() as context:
        context.prec = 60
        return bridge(payload)


def bridge(payload):
    inputs = {}
    for side in ('baseline','current'):
        row = payload.get(side)
        require(isinstance(row,dict),'البيانات المرجعية والحالية مطلوبة')
        values = {key:amount(row.get(key),Decimal('1e10'),key!='fx')
                  for key in ('usd','fx','freight','service','list_price')}
        values['discount'] = amount(row.get('discount'),Decimal(100))/100
        values['source'] = label(row.get('source'),300)
        inputs[side] = values
    before, after = inputs.values()
    a,b = before,after
    effects = {
        'list_price':(b['list_price']-a['list_price'])*(1-a['discount']),
        'discount':-b['list_price']*(b['discount']-a['discount']),
        'supplier':-(b['usd']-a['usd'])*a['fx'],
        'currency':-b['usd']*(b['fx']-a['fx']),
        'freight':a['freight']-b['freight'],
        'service':a['service']-b['service'],
    }
    def contribution(row):
        return row['list_price']*(1-row['discount'])-row['usd']*row['fx']-row['freight']-row['service']
    initial, final = contribution(a), contribution(b)
    # Decimal strings preserve the audit representation across the API.
    return {'status':'COMPUTED','unit':'IQD/unit',
            'baseline_contribution':str(initial),'current_contribution':str(final),
            'contribution_change':str(final-initial),'reconciliation':str(final-initial-sum(effects.values())),
            'drivers':[{'driver':k,'effect':str(v)} for k,v in effects.items()],
            'sources':[{'period':k,'source':v['source']} for k,v in inputs.items()],
            'method':'سعر المورد عند صرف الأساس، ثم أثر الصرف عند سعر المورد الجديد. يؤخذ أثر الخصم عند سعر القائمة الجديد.'}
