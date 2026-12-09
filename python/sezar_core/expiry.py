"""Expiry eligibility with caller-supplied perishable policy."""
from datetime import date


def valid_expiry(value):
    try:
        return date.fromisoformat(value).isoformat() == value
    except (TypeError, ValueError):
        return False

def evaluate(stock, horizon_end, policy):
    due = [r for r in stock['inbound'] if r['bucket'] == 'confirmed' and r['remaining'] > 0
           and r['expected_on'] <= horizon_end]
    available = max(0, stock['available'])
    if not policy['perishable']:
        return {'expiry_status':'NON_PERISHABLE',
                'available':max(0,stock['available']+sum(l.get('expired',0) for l in stock['lots'])), 'receipts':due,
                'excluded_on_hand':0, 'excluded_inbound':0, 'missing_lots':[]}
    lots = [lot for lot in stock['lots'] if lot['available'] > 0]
    missing = [{'kind':'on_hand','reference':lot['code'] or lot['id'],'units':lot['available']}
               for lot in lots if not valid_expiry(lot['expiry'])]
    missing.extend({'kind':'inbound','reference':r.get('lot_code') or r['reference'],'units':r['remaining']}
                   for r in due if not valid_expiry(r.get('expiry_on')))
    stable = min(available, sum(l['available'] for l in lots
                               if valid_expiry(l['expiry']) and l['expiry'] >= horizon_end))
    receipts = [r for r in due if valid_expiry(r.get('expiry_on')) and r['expiry_on'] >= horizon_end]
    return {'expiry_status':classification(policy,bool(missing)),
            'available':stable, 'receipts':receipts, 'excluded_on_hand':available-stable,
            'excluded_inbound':sum(r['remaining'] for r in due)-sum(r['remaining'] for r in receipts),
            'missing_lots':missing}

def exclusions(records, product=None):
    return [{'product':r.get('product',product), 'warehouse':r.get('warehouse',r.get('id')),
             'excluded_on_hand':r['excluded_on_hand'], 'excluded_inbound':r['excluded_inbound']}
            for r in records if r.get('excluded_on_hand') or r.get('excluded_inbound')]

def classification(policy, has_undated=False):
    if not policy['perishable']:
        return 'NON_PERISHABLE'
    return 'PERISHABLE_UNDATED' if has_undated else 'PERISHABLE_DATED'

def label_filtered(result, filtered):
    if filtered and result['status'] == 'OPTIMAL':
        result['status'] = 'OPTIMAL_ON_FILTERED_DATA'
        if result.get('certificate',{}).get('status') == 'OPTIMAL':
            result['certificate']['status'] = result['status']
    return result
