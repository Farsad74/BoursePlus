"""Volume and participant-count bursts; no price-direction requirement."""
from statistics import median


def detect_flow(metric, state, previous, settings):
    """Update the legacy CLI flow baseline and replace its price-based alert."""
    metric['alert']=None
    metric['flow_side']=None
    metric['buy_count_multiple']=None
    metric['sell_count_multiple']=None
    if state is None or previous is None:
        return
    old=previous.get('flow_rates',[])
    delta=metric.get('delta')
    if not delta or not metric.get('interval_seconds'):
        if state is previous:
            return
        state['flow_rates']=[]
        return
    seconds=metric['interval_seconds']
    keys=('Buy_CountI','Buy_CountN','Sell_CountI','Sell_CountN')
    if any(delta.get(k) is None or delta[k]<0 for k in keys):
        state['flow_rates']=[]
        return
    buy=delta['Buy_CountI']+delta['Buy_CountN']
    sell=delta['Sell_CountI']+delta['Sell_CountN']
    current=[delta['tvol']/seconds,buy/seconds,sell/seconds]
    if len(old)>=settings.warmup:
        # Compare against prior rates only; this interval enters the baseline last.
        multiples=[value/max(median(r[i] for r in old),1/seconds) for i,value in enumerate(current)]
        metric['volume_multiple'],metric['buy_count_multiple'],metric['sell_count_multiple']=multiples
        volume=delta['tvol']>=settings.min_volume and multiples[0]>=settings.volume_multiple
        buy_jump=buy>=5 and multiples[1]>=settings.volume_multiple
        sell_jump=sell>=5 and multiples[2]>=settings.volume_multiple
        if volume and (buy_jump or sell_jump):
            metric['flow_side']='both' if buy_jump and sell_jump else 'buy' if buy_jump else 'sell'
            metric['alert']='sudden_'+metric['flow_side']
    state['flow_rates']=(old+[current])[-settings.history_size:]
