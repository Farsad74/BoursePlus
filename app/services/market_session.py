"""Explicit Tehran wall-clock session and budget-gated pacing."""
from datetime import datetime, time, timedelta
from app.domain.market_monitor import TEHRAN

OPEN=time(9)
CLOSE=time(12,30)
PURGE=time(23)
SAFE_INTERVAL=1.05  # default documented 300 requests / 300 seconds, with margin
SESSION_REQUEST_TARGET=2900
REQUEST_INTERVAL=15


def session_status(now=None):
    """Describe the daily time window without inferring exchange holidays."""
    now=(now or datetime.now(TEHRAN)).astimezone(TEHRAN)
    start=datetime.combine(now.date(),OPEN,TEHRAN)
    end=datetime.combine(now.date(),CLOSE,TEHRAN)
    purge=datetime.combine(now.date(),PURGE,TEHRAN)
    return {'date':now.date().isoformat(),'now':now.isoformat(timespec='microseconds'),
            'open':start.isoformat(),'close':end.isoformat(),
            'purge_at':purge.isoformat(),'retaining_data':start<=now<purge,
            'next_open':(start if now<start else start+timedelta(days=1)).isoformat(),
            'active':start<=now<end,'export_ready':False,
            'seconds_remaining':max(0,(end-max(start,now)).total_seconds()),
            'timezone':'Asia/Tehran','request_target':SESSION_REQUEST_TARGET}


def pacing_seconds(usage,now=None,*,target_interval=REQUEST_INTERVAL):
    """Return the configured target or longer provider wait when budget is available."""
    remaining=usage.get('remaining')
    if remaining is not None and 'session_remaining' in usage:
        remaining=min(remaining,usage['session_remaining'])
    if not usage.get('configured') or not remaining:
        return None
    return max(target_interval, SAFE_INTERVAL,
               usage.get('retry_after_ms',usage.get('retry_after',0)*1000)/1000)
