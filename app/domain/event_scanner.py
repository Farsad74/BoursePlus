"""Pure event-time scanner. Never mutates the supplied persisted state.

Snapshot timestamps have one-second precision and no source trading date.
Late rows are archived but not reordered/replayed into online indicators.
"""
from dataclasses import dataclass,asdict,fields
from math import exp,log,expm1,fsum,isfinite
from statistics import median
import hashlib
from functools import cached_property
import orjson

from app.domain.market_monitor import analyze,Settings,COUNTERS,TEHRAN,number,source_seconds
from app.domain.hybrid_scanner import enrich
from app.domain.numbers import nonnegative_sum

VERSION=2
TOD_BUCKET=300


@dataclass(frozen=True)
class ScanConfig:
    """Immutable algorithm settings; API models apply additional field bounds."""
    return_window_seconds:int=60
    momentum_window_seconds:int=180
    min_momentum_span_seconds:int=60
    ema_fast_tau:float=30
    ema_slow_tau:float=120
    baseline_window_seconds:int=900
    min_baseline_events:int=5
    max_gap_seconds:int=180
    max_age_seconds:int=300
    future_skew_seconds:int=2
    volume_z_threshold:float=3.5
    min_count_change:int=5
    near_limit_pct:float=.15
    price_jump_pct:float=.2
    slope_threshold_pct_per_min:float=.02
    ema_spread_threshold_pct:float=.05
    cusum_k:float=.5
    cusum_h:float=5
    return_noise_floor_pct_per_min:float=.05
    cooldown_seconds:int=60
    time_of_day_min_days:int=3
    volume_percentile_threshold:float=.98
    volume_log_scale_floor:float=.1
    volume_cusum_k:float=.5
    volume_cusum_h:float=8
    min_notional_rial:float=2_000_000_000
    min_trade_count:int=5
    illiquid_z_threshold:float=4.5
    liquid_z_threshold:float=3
    liquid_daily_notional_rial:float=1_000_000_000_000
    illiquid_daily_notional_rial:float=100_000_000_000
    volume_cooldown_seconds:int=900
    escalation_z_increase:float=2.5
    composite_gate_z:float=1.5
    queue_change_ratio:float=.3
    queue_min_notional_rial:float=2_000_000_000
    queue_trade_confirmation_ratio:float=.5
    cross_share_threshold:float=.95
    base_volume_fraction:float=.3
    history_days:int=20

    @cached_property
    def profile(self):
        """Identify every scanner parameter so changed settings reset the state."""
        return hashlib.sha256(orjson.dumps(asdict(self))).hexdigest()[:16]

    def __post_init__(self):
        """Enforce finite values and cross-field algorithm invariants."""
        if any(field.type is int and not isinstance(getattr(self,field.name),int) for field in fields(self)):
            raise ValueError('Integer scanner settings must be integers.')
        if any(isinstance(v,bool) or not isinstance(v,(int,float)) or not isfinite(v) or v<0 for v in asdict(self).values()):
            raise ValueError('Scanner values must be finite nonnegative numbers.')
        if not 0<self.ema_fast_tau<self.ema_slow_tau or not 0<self.min_momentum_span_seconds<=self.momentum_window_seconds:
            raise ValueError('Invalid time constants or momentum span.')
        if min(self.return_window_seconds,self.baseline_window_seconds,self.max_gap_seconds,self.return_noise_floor_pct_per_min)<=0:
            raise ValueError('Positive scanner windows/scales required.')
        if self.min_baseline_events<3 or self.time_of_day_min_days<2:
            raise ValueError('Insufficient baseline sample requirement.')
        if not 0<self.volume_percentile_threshold<=1 or not 0<self.cross_share_threshold<=1:
            raise ValueError('Percentiles and participant shares must be in (0, 1].')
        if not 0<self.queue_change_ratio<=1 or not 0<self.queue_trade_confirmation_ratio<=1:
            raise ValueError('Invalid queue thresholds.')
        if not 3<=self.history_days<=60 or min(self.volume_log_scale_floor,self.volume_cusum_h,self.escalation_z_increase)<=0:
            raise ValueError('Invalid hybrid history or scale.')
        if self.illiquid_daily_notional_rial>=self.liquid_daily_notional_rial:
            raise ValueError('Liquidity tiers must have increasing notional thresholds.')


def ema(previous,current,seconds,tau):
    """Advance an exponential mean by elapsed source time, not poll count."""
    return previous+(-expm1(-seconds/tau))*(current-previous)


def slope_pct_per_min(points):
    """Fit OLS to log prices and return percentage-log-price units per minute."""
    if len(points)<3:
        return None
    origin=points[0][0]
    xs=[p[0]-origin for p in points]
    ys=[100*log(p[1]/points[0][1]) for p in points]
    mx,my=fsum(xs)/len(xs),fsum(ys)/len(ys)
    denominator=fsum((x-mx)**2 for x in xs)
    return 60*fsum((x-mx)*(y-my) for x,y in zip(xs,ys))/denominator if denominator else None


def robust_stats(values):
    """Return the median and normally scaled median absolute deviation."""
    center=median(values)
    return center,1.4826*median(abs(v-center) for v in values)


def robust_score(value,stats,floor):
    """Standardize a linear rate with absolute and relative scale floors."""
    center,scale=stats
    return (value-center)/max(scale,abs(center)*.1,floor)


def rolling_return(points,seconds,window):
    """Use the latest observed anchor at or before the requested window start."""
    anchors=[p for p in points if p[0]<=seconds-window]
    if not anchors:
        return None,None
    anchor=anchors[-1]
    return (points[-1][1]/anchor[1]-1)*100,seconds-anchor[0]


def volume_window(previous,start,end,volume,window=60):
    """Include observed quiet time; prorate only the boundary interval.

    Source timestamps do not reveal the distribution inside an interval.
    Coalescing consecutive zero intervals also bounds duplicate-only state.
    """
    cutoff=end-window
    intervals=[r for r in previous if r[1]>cutoff]
    if intervals and volume==0 and intervals[-1][2]==0 and intervals[-1][1]==start:
        intervals[-1]=[intervals[-1][0],end,0]
    else:
        intervals.append([start,end,volume])
    exposure=fsum(r[1]-max(r[0],cutoff) for r in intervals)
    observed=fsum(r[2]*(r[1]-max(r[0],cutoff))/(r[1]-r[0]) for r in intervals)
    return intervals,observed/exposure if exposure else None


def _update_market(row,previous,received_at,config=None,settings=None,tod=None):
    """Validate event order and compute price indicators before hybrid gating."""
    config=config or ScanConfig()
    settings=settings or Settings()
    metric,_=analyze(row,None,received_at,settings)
    metric['alert']=None
    metric['flow_side']=None
    metric['buy_count_multiple']=None
    metric['sell_count_multiple']=None
    now=received_at.astimezone(TEHRAN)
    day=now.date().isoformat()
    t=source_seconds(row.get('time'))
    price=metric['last_price']
    values={k:number(row,k) for k in (*COUNTERS,'pl','pf','py','tmin','tmax')}
    profile=f'{config.profile}:{float(settings.volume_multiple):g}:{int(settings.min_volume)}:{float(settings.min_value):g}'
    prior=previous if previous and previous.get('scan_version')==VERSION and previous.get('day')==day and previous.get('profile')==profile else None

    def suppressed(reason,state=prior):
        """Preserve the accepted watermark while suppressing a new trade event."""
        cached=state.get('last_scan',{}) if state else {}
        metric['scan']={**cached,'quality':reason,'event_processed':False,'signals':[],
                        'profile':profile,
                        'watermark':state.get('watermark') if state else None,
                        'source_date_confirmed':False}
        if reason not in ('duplicate','same_time_update'):
            metric['scan'].update(trend='unknown',momentum_ready=False,volume_ready=False,
                                  near_upper_limit=False,near_lower_limit=False,
                                  distance_upper_pct=None,distance_lower_pct=None)
        metric['status']=reason
        metric['delta']=None
        metric['interval_seconds']=None
        return metric,state,None

    # Validate feed time and real provider limits before touching online state.
    if t is None or price is None or price<=0 or any(values[k] is None or values[k]<0 for k in ('tvol','tno','tval')):
        return suppressed('invalid_data')
    age=now.hour*3600+now.minute*60+now.second-t
    if age < -config.future_skew_seconds or age>config.max_age_seconds:
        return suppressed('stale_source_time')
    if not 9*3600<=t<=12*3600+30*60:
        return suppressed('outside_source_session')
    low,high=values['tmin'],values['tmax']
    limits_valid=low is not None and high is not None and 0<low<high
    if low is not None and high is not None and not limits_valid:
        return suppressed('invalid_limits')
    if limits_valid and not low<=price<=high:
        return suppressed('price_outside_limits')
    distance_upper=(high-price)/price*100 if limits_valid else None
    distance_lower=(price-low)/price*100 if limits_valid else None
    near_upper=bool(limits_valid and distance_upper<=config.near_limit_pct)
    near_lower=bool(limits_valid and distance_lower<=config.near_limit_pct)
    limit_metrics={'near_upper_limit':near_upper,'near_lower_limit':near_lower,
                   'distance_upper_pct':distance_upper,'distance_lower_pct':distance_lower}
    fingerprint=[values[k] for k in values]

    def start(reason):
        """Start a fresh indicator baseline without creating an interval sample."""
        lp=log(price)
        scan={'quality':reason,'event_processed':False,'signals':[],'watermark':t,
              'profile':profile,
              'trend':'unknown','momentum_ready':False,'volume_ready':False,'baseline_samples':0,
              'tod_days':0,'baseline_kind':'warming_up','source_date_confirmed':False}
        scan.update(limit_metrics)
        state={'scan_version':VERSION,'profile':profile,'day':day,'watermark':t,'event_seconds':t,
               'values':values,'fingerprint':fingerprint,'points':[[t,price]],'rates':[],'volume_intervals':[],
               'ema_fast':lp,'ema_slow':lp,'cusum_pos':0.,'cusum_neg':0.,'alert_at':{},
               'near_upper':near_upper,'near_lower':near_lower,'last_scan':scan}
        metric['status']=reason
        metric['scan']=scan
        return metric,state,None

    if prior is None:
        return start('baseline')
    if t<prior['watermark']:
        return suppressed('late_event')
    old=prior['values']
    if any(values[k] is not None and old.get(k) is not None and values[k]<old[k] for k in COUNTERS):
        return start('counter_correction')
    if any(values[k]!=old.get(k) for k in ('pf','py','tmin','tmax')):
        return start('reference_change')
    if fingerprint==prior['fingerprint']:
        metric,state,_=suppressed('duplicate',{**prior,'watermark':t} if t>prior['watermark'] else prior)
        # Advancing, unchanged source data establishes zero-volume exposure,
        # without creating another market-event/indicator sample.
        zero={'start':prior['watermark'],'end':t,'volume':0,
              'buy':0 if all(old.get(k) is not None for k in ('Buy_CountI','Buy_CountN')) else None,
              'sell':0 if all(old.get(k) is not None for k in ('Sell_CountI','Sell_CountN')) else None} if t>prior['watermark'] else None
        if zero is not None:
            intervals,rolling_rate=volume_window(prior.get('volume_intervals',[]),prior['watermark'],t,0)
            state={**state,'volume_intervals':intervals,'last_scan':{**state['last_scan'],'rolling_volume_rate':rolling_rate}}
            metric['scan']['rolling_volume_rate']=rolling_rate
        return metric,state,zero
    if t==prior['watermark']:
        # No invented subsecond timestamps. Next advancing timestamp absorbs
        # the whole cumulative change from the last accepted event.
        return suppressed('same_time_update')
    dt=t-prior['watermark']
    idle=prior['watermark']-prior['event_seconds']
    if dt+idle>config.max_gap_seconds:
        return start('gap_baseline')
    delta={k:values[k]-old[k] if values[k] is not None and old.get(k) is not None else None for k in COUNTERS}
    if delta['tvol']==0 and (delta['tno']>0 or delta['tval']>0 or price!=old['pl']):
        return start('inconsistent_counters')
    metric['delta']=delta
    metric['interval_seconds']=dt
    buy=nonnegative_sum([delta['Buy_CountI'],delta['Buy_CountN']])
    sell=nonnegative_sum([delta['Sell_CountI'],delta['Sell_CountN']])
    dv=delta['tvol']
    inc=100*expm1(log(price/old['pl']))
    rate=dv/dt
    price_rate=100*log(price/old['pl'])/dt*60
    metric['price_change_pct']=inc
    metric['volume_per_second']=rate
    metric['direction']='rising' if inc>0 else 'falling' if inc<0 else 'flat'
    metric['retail_net_volume']=(delta['Buy_I_Volume']-delta['Sell_I_Volume']) if delta['Buy_I_Volume'] is not None and delta['Sell_I_Volume'] is not None else None
    for side in ('Buy','Sell'):
        client=[delta[f'{side}_I_Volume'],delta[f'{side}_N_Volume']]
        if all(v is not None for v in client) and sum(client)!=dv:
            metric['retail_net_volume']=None
            metric['warnings'].append('Client volumes may lag traded volume.')

    # Keep enough accepted price history for all return and momentum windows.
    points=[*prior['points'],[t,price]]
    horizon=max(config.return_window_seconds,config.momentum_window_seconds,300)
    while len(points)>2 and points[1][0]<t-horizon:
        points.pop(0)
    points=points[-1024:]
    window=[p for p in points if p[0]>=t-config.momentum_window_seconds]
    momentum_ready=len(window)>=3 and window[-1][0]-window[0][0]>=config.min_momentum_span_seconds
    slope=slope_pct_per_min(window) if momentum_ready else None
    fast=ema(ema(prior['ema_fast'],log(old['pl']),idle,config.ema_fast_tau),log(price),dt,config.ema_fast_tau)
    slow=ema(ema(prior['ema_slow'],log(old['pl']),idle,config.ema_slow_tau),log(price),dt,config.ema_slow_tau)
    spread=100*expm1(fast-slow)
    trend=('rising' if slope is not None and slope>=config.slope_threshold_pct_per_min and spread>=config.ema_spread_threshold_pct else
           'falling' if slope is not None and slope<=-config.slope_threshold_pct_per_min and spread<=-config.ema_spread_threshold_pct else
           'flat' if momentum_ready else 'unknown')
    short,short_span=rolling_return(points,t,config.return_window_seconds)
    long_return,long_span=rolling_return(points,t,300)
    # Current rates are appended only after all reference comparisons finish.
    history=[r for r in prior['rates'] if r[0]>=t-config.baseline_window_seconds]
    volume_ready=len(history)>=config.min_baseline_events
    baseline_kind='rolling' if volume_ready else 'warming_up'
    stats=None
    tod=tod or {}
    if tod.get('days',0)>=config.time_of_day_min_days:
        stats=tod['volume']
        volume_ready=True
        baseline_kind='time_of_day'
    elif volume_ready:
        stats=robust_stats([r[1] for r in history])
    z=None
    if stats is not None:
        z=robust_score(rate,stats,1.)
        metric['volume_multiple']=rate/max(stats[0],1.)
        metric['baseline_volume_per_second']=stats[0]
    else:
        metric['volume_multiple']=None
    for label,index,count in [('buy',2,buy),('sell',3,sell)]:
        samples=[r[index] for r in history if r[index] is not None]
        baseline=(tod.get(label) if tod.get(label+'_days',0)>=config.time_of_day_min_days else
                  robust_stats(samples) if len(samples)>=config.min_baseline_events else None)
        metric[label+'_count_multiple']=(count/dt/max(baseline[0],1/30) if count is not None and baseline is not None else None)
    # Price CUSUM decays during observed quiet time and accumulates on new events.
    price_history=[r[4] for r in history]
    pos=max(0,prior['cusum_pos']-config.cusum_k*idle/30)
    neg=min(0,prior['cusum_neg']+config.cusum_k*idle/30)
    if len(price_history)>=config.min_baseline_events:
        center,scale=robust_stats(price_history)
        score=(price_rate-center)/max(scale,config.return_noise_floor_pct_per_min)
        pos=max(0,pos+(score-config.cusum_k)*dt/30)
        neg=min(0,neg+(score+config.cusum_k)*dt/30)
    alert_at=dict(prior['alert_at'])
    signals=[]
    def signal(kind):
        if t-alert_at.get(kind,-100000)>=config.cooldown_seconds:
            signals.append(kind)
            alert_at[kind]=t
    # Hybrid enrichment later replaces these legacy volume signals.
    if volume_ready and dv>=settings.min_volume and metric['volume_multiple']>=settings.volume_multiple and z>=config.volume_z_threshold:
        bj=buy is not None and buy>=config.min_count_change and metric['buy_count_multiple'] is not None and metric['buy_count_multiple']>=settings.volume_multiple
        sj=sell is not None and sell>=config.min_count_change and metric['sell_count_multiple'] is not None and metric['sell_count_multiple']>=settings.volume_multiple
        side='both' if bj and sj else 'buy' if bj else 'sell' if sj else None
        metric['flow_side']=side
        signal('sudden_'+side if side else 'volume_burst')
    if abs(inc)>=config.price_jump_pct:
        signal('price_jump_up' if inc>0 else 'price_jump_down')
    if pos>=config.cusum_h:
        signal('regime_up');pos=0.
    if neg<=-config.cusum_h:
        signal('regime_down');neg=0.
    if near_upper and not prior['near_upper']:
        signal('near_upper_limit')
    if near_lower and not prior['near_lower']:
        signal('near_lower_limit')
    if momentum_ready and trend in ('rising','falling') and trend!=prior['last_scan'].get('trend'):
        signal('momentum_up' if trend=='rising' else 'momentum_down')
    rates=[*history,[t,rate,buy/dt if buy is not None else None,sell/dt if sell is not None else None,price_rate,dv,dt]][-128:]
    intervals,rolling_rate=volume_window(prior.get('volume_intervals',[]),prior['watermark'],t,dv)
    metric['baseline_samples']=len(history)
    metric['alert']=signals[0] if signals else None
    metric['status']='ready' if volume_ready else 'warming_up'
    scan={'quality':'accepted','event_processed':True,'signals':signals,'watermark':t,
          'profile':profile,
          'incremental_return_pct':inc,'rolling_return_pct':short,'rolling_return_span_seconds':short_span,
          'return_300_pct':long_return,'return_300_span_seconds':long_span,'slope_pct_per_min':slope,
          'ema_fast':exp(fast),'ema_slow':exp(slow),'ema_spread_pct':spread,'trend':trend,
          'momentum_ready':momentum_ready,'volume_ready':volume_ready,'baseline_samples':len(history),
          'volume_z':z,'volume_baseline_rate':stats[0] if stats else None,'baseline_kind':baseline_kind,
          'tod_days':tod.get('days',0),'rolling_volume_rate':rolling_rate,
          'cusum_pos':pos,'cusum_neg':neg,**limit_metrics,'source_date_confirmed':False}
    state={'scan_version':VERSION,'profile':profile,'day':day,'watermark':t,'event_seconds':t,
           'values':values,'fingerprint':fingerprint,'points':points,'rates':rates,'volume_intervals':intervals,
           'ema_fast':fast,'ema_slow':slow,'cusum_pos':pos,'cusum_neg':neg,'alert_at':alert_at,
           'near_upper':near_upper,'near_lower':near_lower,'last_scan':scan}
    metric['scan']=scan
    sample={'start':prior['watermark'],'end':t,'volume':dv,'buy':buy,'sell':sell}
    return metric,state,sample


def update(row,previous,received_at,config=None,settings=None,tod=None,history=None):
    """Run the active event scanner and apply hybrid eligibility and cooldowns."""
    config=config or ScanConfig()
    settings=settings or Settings()
    metric,state,sample=_update_market(row,previous,received_at,config,settings,tod)
    return enrich(row,previous,metric,state,sample,received_at,config,history,settings)
