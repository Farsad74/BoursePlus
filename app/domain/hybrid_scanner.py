"""Causal volume/queue analysis on observed intervals and qualified minute bars.

No current observation enters its own reference distribution. An interpolated
minute is never eligible for a one-minute alert or the composite score gate.
"""
from datetime import date, timedelta
from math import log1p, fsum
from statistics import median

from app.domain.market_monitor import number, source_seconds, TEHRAN

OPEN=9*3600
CLOSE=12*3600+30*60
SCALES=(1,5,15,60,120,180)
COUNTERS=('tvol','tval','tno','Buy_I_Volume','Sell_I_Volume','Buy_N_Volume',
          'Sell_N_Volume','Buy_CountI','Sell_CountI')
# Compact minute bar: minute, observed seconds, estimated, invalid, counters..., price.
VOLUME=4
VALUE=5
PRICE=VOLUME+len(COUNTERS)
SIGNAL_PRIORITIES={
    'buy_queue_depletion':4,
    'sell_queue_absorption':4,
    'creeping_volume':3,
    'volume_spike':2,
    'interval_volume_spike':2,
    'base_volume_burst':2,
}


def robust_log(value, reference, floor=.1):
    """Score volume against prior log volumes and a strict empirical percentile."""
    if not reference:
        return None
    xs=[log1p(max(0,x)) for x in reference]
    center=median(xs)
    scale=1.4826*median(abs(x-center) for x in xs)
    return {'z':(log1p(max(0,value))-center)/max(scale,floor),
            'percentile':sum(x<value for x in reference)/len(reference),
            'median':median(reference),'mad':scale,'samples':len(reference)}


def aggregate(bars,end_minute,minutes):
    """Sum a fully covered, valid window while preserving interpolation flags."""
    wanted=list(range(end_minute-minutes+1,end_minute+1))
    if not wanted or wanted[0]<0:
        return None
    lookup={int(b[0]):b for b in bars}
    rows=[lookup.get(i) for i in wanted]
    if any(b is None or b[1]<59.999 or b[3] for b in rows):
        return None
    totals=[fsum(b[i] for b in rows) if all(b[i] is not None for b in rows) else None for i in range(VOLUME,PRICE)]
    return {'volume':totals[0],'notional':totals[1],'trades':totals[2],
            'retail_buy':totals[3],'retail_sell':totals[4],
            'institutional_buy':totals[5],'institutional_sell':totals[6],
            'retail_buy_count':totals[7],'retail_sell_count':totals[8],
            'estimated':any(b[2] for b in rows),'observed_seconds':minutes*60}


def append_interval(bars,start,end,delta,price):
    """Copy minute bars and prorate observed counter deltas across boundaries."""
    result=[list(b) for b in bars]
    changed=[]
    if end<=start:
        return result,changed
    lookup={int(b[0]):b for b in result}
    cursor=max(start,OPEN)
    while cursor<min(end,CLOSE):
        minute=int((cursor-OPEN)//60)
        stop=min(end,OPEN+(minute+1)*60,CLOSE)
        seconds=stop-cursor
        fraction=seconds/(end-start)
        bar=lookup.get(minute)
        if bar is None:
            bar=[minute,0,False,False]+[0]*len(COUNTERS)+[price]
            lookup[minute]=bar
            result.append(bar)
        # Splitting a nonzero interval across a minute boundary is an estimate.
        estimated=(delta.get('tvol',0)>0 and
                   (start<OPEN+minute*60 or end>OPEN+(minute+1)*60 or end-start>60))
        bar[1]+=seconds
        bar[2]=bar[2] or estimated
        for index,name in enumerate(COUNTERS,VOLUME):
            value=delta.get(name)
            bar[index]=(bar[index]+value*fraction if bar[index] is not None and value is not None else None)
        bar[PRICE]=price
        changed.append(minute)
        cursor=stop
    return sorted(result,key=lambda b:b[0]),sorted(set(changed))


def historical_windows(history,end_minute,minutes,day):
    """Select complete same-time windows strictly before the observation day."""
    result=[]
    for session in (history or {}).get('window_sessions',(history or {}).get('sessions',[])):
        if session['day']>=day:
            continue
        start=end_minute-minutes+1
        if start<0:
            continue
        prefix=session['volume_prefix']
        covered=session.get('exact_prefix') if minutes==1 else session['coverage_prefix']
        if covered is None:continue
        if covered[end_minute+1]-covered[start]!=minutes:
            continue
        result.append((session['day'],prefix[end_minute+1]-prefix[start]))
    return result


def compare_scale(bars,end_minute,minutes,history,day,config):
    """Compare one completed scale with same-time history or equal prior windows."""
    current=aggregate(bars,end_minute,minutes)
    output={'minutes':minutes,'volume':None,'estimated_volume':None,'ready':False,
            'eligible':False,'quality':'missing','z':None,'percentile':None,'samples':0,
            'baseline_kind':'insufficient','historical_samples':0,'previous_day_ratio':None,'previous_week_ratio':None,
            'monthly_median':None,'monthly_trimmed_mean':None,'expected_volume':None,
            'seasonal_ratio':None}
    if current is None:
        return output
    exact=not current['estimated']
    output.update(current,volume=current['volume'] if exact or minutes>1 else None,
                  estimated_volume=current['volume'] if not exact else None,
                  quality='observed' if exact else 'interpolated')
    refs=historical_windows(history,end_minute,minutes,day)
    output['historical_samples']=len(refs)
    values=[v for _,v in refs]
    if values:
        output['monthly_median']=median(values)
        ordered=sorted(values);cut=int(len(ordered)*.1)
        trimmed=ordered[cut:len(ordered)-cut] if cut else ordered
        output['monthly_trimmed_mean']=fsum(trimmed)/len(trimmed)
        latest=max(refs,key=lambda r:r[0])
        output['previous_day_ratio']=current['volume']/latest[1] if latest[1]>0 else None
        output['previous_day']=latest[0]
        week=(date.fromisoformat(day)-timedelta(days=7)).isoformat()
        week_volume=next((v for d,v in refs if d==week),None)
        output['previous_week_ratio']=current['volume']/week_volume if week_volume else None
    if len(values)>=config.time_of_day_min_days:
        output['baseline_kind']='same_time_history'
    else:
        # Equal-length, non-overlapping preceding windows. Opening minute is separate.
        values=[]
        if end_minute>0:
            for end in range(end_minute-minutes,minutes-1,-minutes):
                prior=aggregate(bars,end,minutes)
                if prior and (minutes>1 or not prior['estimated']):
                    values.append(prior['volume'])
                if len(values)>=128:
                    break
        output['baseline_kind']='rolling_equal_windows' if len(values)>=config.min_baseline_events else 'insufficient'
    if end_minute==0 and output['baseline_kind']!='same_time_history':
        values=[]
        output['baseline_kind']='opening_auction_warming_up'
    if len(values)>= (config.time_of_day_min_days if output['baseline_kind']=='same_time_history' else config.min_baseline_events):
        output.update(robust_log(current['volume'],values,config.volume_log_scale_floor))
        output['ready']=True
        output['eligible']=minutes>1 or exact
    shares=(history or {}).get('minute_shares',[])
    total=(history or {}).get('median_daily_volume')
    if total and len(shares)==210 and end_minute-minutes+1>=0:
        expected=total*fsum(shares[end_minute-minutes+1:end_minute+1])
        output['expected_volume']=expected
        output['seasonal_ratio']=current['volume']/expected if expected>0 else None
    return output


def participant_metrics(values):
    """Calculate imbalance and per-capita volume only for coherent counter data."""
    volume=values.get('volume')
    buy,sell=values.get('retail_buy'),values.get('retail_sell')
    buy_n,sell_n=values.get('institutional_buy'),values.get('institutional_sell')
    coherent=bool(volume is not None and volume>0 and all(v is not None and v>=0 for v in (buy,sell,buy_n,sell_n))
                  and abs(buy+buy_n-volume)<=max(1,volume*.01)
                  and abs(sell+sell_n-volume)<=max(1,volume*.01))
    result={'coherent':coherent,'imbalance':None,'buy_per_capita':None,'sell_per_capita':None}
    if coherent:
        result['imbalance']=max(-1,min(1,(buy-sell)/volume))
        for side in ('buy','sell'):
            count=values.get('retail_'+side+'_count')
            if count is not None and count>0:
                result[side+'_per_capita']=values['retail_'+side]/count
    return result


def queue_snapshot(row):
    """Recognize a locked queue only with valid limits and no opposing volume."""
    low,high=number(row,'tmin'),number(row,'tmax')
    bp,bq,ap,aq=(number(row,k) for k in ('pd1','qd1','po1','qo1'))
    available=all(v is not None and v>=0 for v in (bp,bq,ap,aq)) and low is not None and high is not None and 0<low<high
    regime='unknown'
    if available:
        regime=('locked_buy' if bp==high and bq>0 and aq==0 else
                'locked_sell' if ap==low and aq>0 and bq==0 else 'normal')
    return {'regime':regime,'bid_price':bp,'bid_volume':bq,'ask_price':ap,'ask_volume':aq}


def enrich(row,previous,metric,state,sample,received_at,config,history,settings):
    """Qualify volume, book and price signals without mutating persisted state."""
    scan=metric['scan']
    quality=scan['quality']
    day=received_at.astimezone(TEHRAN).date().isoformat()
    previous=previous or {}
    old=previous.get('hybrid',{}) if previous.get('day')==day and previous.get('profile')==scan.get('profile') else {}
    # Never mutate caller-owned state; the enclosing SQLite transaction may fail.
    hybrid={**old,'day':day,'bars':old.get('bars',[]),'changed_minutes':[],
            'interval_history':old.get('interval_history',[]),'volume_cusum':old.get('volume_cusum',0),
            'evidence_seconds':old.get('evidence_seconds',0)}
    signals=[]
    flags=[]
    legacy_volume={'volume_burst','sudden_buy','sudden_sell','sudden_both'}
    original=[s for s in scan.get('signals',[]) if s not in legacy_volume]
    accepted=quality in ('accepted','duplicate','same_time_update','baseline')
    reset=quality in ('counter_correction','reference_change','gap_baseline','inconsistent_counters')
    if not accepted and not reset:
        metric.update(candidate=False,anomaly_score=None,retail_imbalance=None,queue_regime='unknown',alert=None)
        scan.update(composite_gate=False,composite_score=None,signals=[])
        scan.update(research_version=2,confidence='insufficient_data',history_days=(history or {}).get('healthy_days',0),
                    historical_target_days=config.history_days,analysis_flags=[quality])
        return metric,state,sample
    if quality in ('duplicate','same_time_update') and sample is None and queue_snapshot(row)==old.get('book'):
        metric.update(candidate=False,anomaly_score=None,retail_imbalance=scan.get('participants',{}).get('imbalance'),
                      queue_regime=scan.get('queue',{}).get('regime','unknown'),alert=None)
        scan.update(composite_gate=False,composite_score=None,signals=[])
        return metric,state,sample
    t=source_seconds(row.get('time'))
    if reset:
        hybrid['volume_cusum']=0
        hybrid['evidence_seconds']=0
        minute=int((t-OPEN)//60) if t is not None else -1
        hybrid['bars']=[list(b) for b in hybrid['bars']]
        for b in hybrid['bars']:
            if b[0]==minute:b[3]=True
        hybrid['invalid_minutes']=sorted(set([*old.get('invalid_minutes',[]),minute]))
        flags.append(quality)
    interval_stats=None
    delta=metric.get('delta') or ({k:0 for k in COUNTERS} if sample and sample['volume']==0 else {})
    if sample is not None and quality in ('accepted','duplicate'):
        start,end=sample['start'],sample['end']
        dt=end-start
        bars,changed=append_interval(hybrid['bars'],start,end,delta,metric.get('last_price'))
        for b in bars:
            if b[0] in hybrid.get('invalid_minutes',[]):b[3]=True
        hybrid['bars'],hybrid['changed_minutes']=bars,changed
        if dt>60:flags.append('missing_minute_interval')
        history_rates=[r[1] for r in hybrid['interval_history'] if r[0]>=end-config.baseline_window_seconds]
        rate=sample['volume']/dt*60
        shares=(history or {}).get('minute_shares',[])
        total=(history or {}).get('median_daily_volume')
        if total and len(shares)==210 and (history or {}).get('healthy_days',0)>=config.time_of_day_min_days:
            cursor=start;expected=0.
            while cursor<end:
                minute=int((cursor-OPEN)//60)
                stop=min(end,OPEN+(minute+1)*60)
                if 0<=minute<210:expected+=total*shares[minute]*(stop-cursor)/60
                cursor=stop
            rate=sample['volume']/max(expected,1.)
        continuous=start>=OPEN+60
        if continuous and len(history_rates)>=config.min_baseline_events:
            interval_stats=robust_log(rate,history_rates,config.volume_log_scale_floor)
            hybrid['volume_cusum']=max(0,hybrid['volume_cusum']+(min(6,interval_stats['z'])-config.volume_cusum_k)*dt/60)
            hybrid['evidence_seconds']=(hybrid['evidence_seconds']+dt if interval_stats['z']>config.volume_cusum_k else 0)
        if continuous:
            hybrid['interval_history']=[r for r in hybrid['interval_history'] if r[0]>=end-config.baseline_window_seconds][-127:]+[[end,rate]]
    # Score only completed minutes; an open minute cannot become exact evidence.
    end_minute=int((t-OPEN)//60)-1 if t is not None else -1
    scales={str(w):compare_scale(hybrid['bars'],end_minute,w,history,day,config) for w in SCALES}
    one,fifteen,hour=scales['1'],scales['15'],scales['60']
    daily_notional=(history or {}).get('median_daily_notional')
    tier=('unknown' if daily_notional is None else 'liquid' if daily_notional>=config.liquid_daily_notional_rial
          else 'illiquid' if daily_notional<config.illiquid_daily_notional_rial else 'standard')
    threshold=(config.liquid_z_threshold if tier=='liquid' else config.illiquid_z_threshold if tier in ('illiquid','unknown') else config.volume_z_threshold)
    notional_min=max(settings.min_value,config.min_notional_rial*(1.5 if tier in ('illiquid','unknown') else 1))
    def gate(values):
        """Require observed trade notional and count for trade-based evidence."""
        return bool(values and values.get('notional') is not None and values['notional']>=notional_min
                    and values.get('trades') is not None and values['trades']>=config.min_trade_count)
    def volume_gate(values):
        """Apply the configured volume minimum after the shared trade gate."""
        return gate(values) and values.get('volume') is not None and values['volume']>=settings.min_volume
    # Trade gates use observed notional/counts, independently of price direction.
    current_values={'volume':delta.get('tvol'),'notional':delta.get('tval'),'trades':delta.get('tno'),
                    'retail_buy':delta.get('Buy_I_Volume'),'retail_sell':delta.get('Sell_I_Volume'),
                    'institutional_buy':delta.get('Buy_N_Volume'),'institutional_sell':delta.get('Sell_N_Volume'),
                    'retail_buy_count':delta.get('Buy_CountI'),'retail_sell_count':delta.get('Sell_CountI')}
    flow=participant_metrics(current_values)
    flow['window_seconds']=metric.get('interval_seconds')
    if flow['buy_per_capita'] is None or flow['sell_per_capita'] is None:
        fallback=participant_metrics(fifteen)
        if fallback['coherent']:
            flow={**fallback,'window_seconds':900,'fallback':'15m_counter_delay'}
    spike=bool(one['ready'] and one['eligible'] and one['z']>threshold
               and one['percentile']>config.volume_percentile_threshold and volume_gate(one))
    interval_spike=bool(interval_stats and interval_stats['z']>threshold
                        and interval_stats['percentile']>config.volume_percentile_threshold and volume_gate(current_values))
    cross=False
    volume=current_values['volume']
    if flow['coherent'] and volume and interval_stats and interval_stats['z']>4:
        buy_n,sell_n=current_values['institutional_buy']/volume,current_values['institutional_sell']/volume
        buy_i,sell_i=current_values['retail_buy']/volume,current_values['retail_sell']/volume
        cross=abs(scan.get('incremental_return_pct') or 0)<=.05 and (
            (buy_n>=config.cross_share_threshold and sell_i>=config.cross_share_threshold) or
            (sell_n>=config.cross_share_threshold and buy_i>=config.cross_share_threshold))
        if cross:flags.append('suspected_cross_trade')
    special=any(str(row.get('l18') or '').endswith(suffix) for suffix in ('2','3','4','۲','۳','۴'))
    if special:flags.append('special_instrument')
    if not flow['coherent'] and volume:flags.append('participant_counters_lagging')
    opening=bool(t is not None and t<OPEN+60)
    if opening:flags.append('opening_auction')
    eligible=accepted and not cross and not special
    if sample and not opening and eligible:
        if spike and end_minute!=old.get('last_spike_minute'):
            signals.append('volume_spike');hybrid['last_spike_minute']=end_minute
        elif interval_spike and not spike:
            signals.append('interval_volume_spike')
        five=scales['5']
        if hybrid['volume_cusum']>=config.volume_cusum_h and hybrid['evidence_seconds']>=300 and volume_gate(five):
            signals.append('creeping_volume');hybrid['volume_cusum']=0;hybrid['evidence_seconds']=0
        bvol=number(row,'bvol')
        bv_ratio=five.get('volume')/bvol if bvol and five.get('volume') is not None else None
        if bv_ratio is not None and bv_ratio>=config.base_volume_fraction and volume_gate(five):
            signals.append('base_volume_burst')
    else:
        bvol=number(row,'bvol');bv_ratio=None
    # Independently timestamp order-book changes by receive time; trade timestamps
    # can remain unchanged while quotes change. This never advances price indicators.
    book=queue_snapshot(row)
    prior_book=old.get('book')
    book_changed=prior_book is not None and book!=prior_book
    queue={'regime':book['regime'],'change':None,'change_per_second':None,'observation_seconds':None,
           'trade_confirmation_ratio':None,'interpretation':None}
    received_seconds=received_at.timestamp()
    if eligible and prior_book and book_changed and 0<received_seconds-old.get('book_at',0)<=config.max_gap_seconds:
        regime=prior_book['regime'] if prior_book['regime'].startswith('locked_') else book['regime'] if prior_book['regime']=='normal' else 'unknown'
        side='buy' if regime=='locked_buy' else 'sell' if regime=='locked_sell' else None
        if side:
            field='bid_volume' if side=='buy' else 'ask_volume'
            price_field='bid_price' if side=='buy' else 'ask_price'
            queue_price=prior_book[price_field] if prior_book['regime'].startswith('locked_') else book[price_field]
            old_q=(prior_book[field] or 0) if prior_book[price_field]==queue_price else 0
            new_q=(book[field] or 0) if book[price_field]==queue_price else 0
            change=new_q-old_q
            dv=number(row,'tvol')
            previous_volume=old.get('book_volume')
            traded=dv-previous_volume if dv is not None and previous_volume is not None and dv>=previous_volume else None
            ratio=traded/(-change) if change<0 and traded is not None else None
            elapsed=received_seconds-old['book_at']
            queue.update(change=change,change_per_second=change/elapsed,observation_seconds=elapsed,trade_confirmation_ratio=ratio)
            meaningful=abs(change)/max(old_q,1)>=config.queue_change_ratio and abs(change)*(queue_price or 0)>=config.queue_min_notional_rial
            if meaningful and change<0:
                if ratio is not None and ratio>=config.queue_trade_confirmation_ratio and gate(current_values) and (spike or interval_spike):
                    signals.append('buy_queue_depletion' if side=='buy' else 'sell_queue_absorption')
                    queue['interpretation']='trade_consistent_depletion'
                elif traded is not None and traded<abs(change)*.2:
                    queue['interpretation']='possible_cancellation'
                    flags.append('possible_queue_cancellation')
            if meaningful and change>0 and traded is not None and traded<=change*.05:
                signals.append('queue_surge');queue['interpretation']='queue_growth_without_trades'
    if accepted:
        hybrid.update(book=book,book_at=received_seconds,book_volume=number(row,'tvol'))
    # Composite weights are fixed; unavailable components are not renormalized.
    components={'1m':one,'15m':fifteen,'60m':hour}
    mapped={key:max(0,min(100,(value['z'] or 0)/7*100)) if value['ready'] and value['eligible'] else None for key,value in components.items()}
    month_z=one['z'] if one['baseline_kind']=='same_time_history' and one['ready'] else None
    mapped['month']=max(0,min(100,month_z/7*100)) if month_z is not None and one['eligible'] else None
    composite_gate=bool(eligible and not opening and one['ready'] and one['eligible'] and fifteen['ready']
                        and one['z']>=config.composite_gate_z and fifteen['z']>=config.composite_gate_z and volume_gate(one))
    raw_score=fsum((mapped[key] or 0)*weight for key,weight in (('1m',.4),('15m',.3),('60m',.2),('month',.1)))
    score=round(raw_score,2) if composite_gate else None
    if not composite_gate:flags.append('multiscale_confirmation_missing')
    if (history or {}).get('healthy_days',0)<config.history_days:flags.append('historical_warmup')
    if not gate(current_values) and not gate(one):flags.append('minimum_notional_or_trades')
    if one['quality']=='interpolated':flags.append('minute_interpolated')
    # Price events also require traded liquidity. Order-only events use queue notional.
    if gate(current_values) and eligible and not opening:signals+=original
    severity=max([x for x in (one.get('z') if one['eligible'] else None,
                               interval_stats['z'] if interval_stats else None) if x is not None] or [0])
    priority=max((SIGNAL_PRIORITIES.get(kind,1) for kind in signals),default=0)
    # A stronger or higher-priority signal can bypass the per-symbol cooldown.
    last=old.get('last_alert',{})
    clock=received_seconds
    escalation=bool(signals and last and (severity>=last.get('severity',0)+config.escalation_z_increase or priority>last.get('priority',0)))
    if signals and clock-last.get('at',-1e12)<config.volume_cooldown_seconds and not escalation:
        signals=[]
    if signals:
        hybrid['last_alert']={'at':clock,'severity':severity,'priority':priority}
    if not accepted:signals=[]
    signals=sorted(dict.fromkeys(signals),key=lambda kind:SIGNAL_PRIORITIES.get(kind,1),reverse=True)
    scan.update(signals=signals,volume_z=one.get('z') if one['ready'] else (interval_stats or {}).get('z'),
                baseline_kind=one['baseline_kind'] if one['ready'] else 'observed_interval' if interval_stats else 'warming_up',
                baseline_samples=one['samples'] if one['ready'] else (interval_stats or {}).get('samples',0),
                volume_percentile=one.get('percentile') if one['ready'] else (interval_stats or {}).get('percentile'),
                volume_ready=one['ready'] or interval_stats is not None,volume_scales=scales,
                interval_volume_z=(interval_stats or {}).get('z'),volume_cusum=hybrid['volume_cusum'],
                volume_evidence_seconds=hybrid['evidence_seconds'],liquidity_tier=tier,effective_volume_z_threshold=threshold,
                min_notional_rial=notional_min,participants=flow,queue=queue,base_volume_5m_ratio=bv_ratio,
                composite_score=score,composite_gate=composite_gate,score_components=mapped,
                raw_composite_score=round(raw_score,2),analysis_flags=list(dict.fromkeys(flags)),
                history_days=(history or {}).get('healthy_days',0),history_window_days=(history or {}).get('observed_days',(history or {}).get('healthy_days',0)),historical_target_days=config.history_days,
                confidence='confirmed_multiscale' if composite_gate else 'provisional' if signals else 'warming_up',
                alert_escalation=bool(signals and escalation),research_version=2)
    metric['alert']=scan['signals'][0] if scan['signals'] else None
    metric['anomaly_score']=score
    metric['retail_imbalance']=flow['imbalance']
    metric['queue_regime']=queue['regime']
    metric['candidate']=bool(composite_gate and not cross and not special)
    if state is not None:
        state={**state,'hybrid':hybrid,'last_scan':scan}
    return metric,state,sample
