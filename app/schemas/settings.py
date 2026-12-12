"""Validated API request models."""
from math import ceil
from typing import Annotated
from pydantic import BaseModel, ConfigDict, Field, RootModel, StrictInt, model_validator
from app.domain.event_scanner import ScanConfig
from app.services.market_session import SAFE_INTERVAL

class FetchSettings(BaseModel):
    """Monitor thresholds used by one fetch or saved for future captures."""
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    volume_multiple: float = Field(default=3, gt=1, le=1000)
    min_volume: int = Field(default=1000, ge=0, le=10 ** 15)
    min_value: float = Field(default=100000000, ge=0, le=10 ** 20)
    price_move_pct: float = Field(default=0.2, gt=0, le=100)
    automatic: bool | None = None

class CollectionInterval(BaseModel):
    """Persist the target interval without changing scanner thresholds."""
    model_config = ConfigDict(extra='forbid')
    interval_seconds: int = Field(ge=ceil(SAFE_INTERVAL), le=86400, strict=True)

class UsageSettings(BaseModel):
    """Aggregate local allowance; zero is an explicit collection pause."""
    model_config = ConfigDict(extra='forbid')
    daily_budget: int = Field(ge=0, le=100000, strict=True)

class KeyUsageSettings(RootModel[dict[str, Annotated[StrictInt, Field(ge=0, le=100000)]]]):
    """Per-key limits; the active pool validates key labels and its stricter cap."""
    pass

class ExportSettings(BaseModel):
    """Pin exports to one report and an optional unique symbol selection."""
    model_config = ConfigDict(extra='forbid')
    poll_id: int = Field(gt=0, strict=True)
    symbol_ids: list[str] | None = Field(default=None, max_length=20000)

class ScanSettings(BaseModel):
    """Bound scanner input before the domain model checks related thresholds."""
    model_config = ConfigDict(extra='forbid', allow_inf_nan=False)
    # Event timing, freshness and momentum windows.
    return_window_seconds: int = Field(default=60, ge=10, le=900)
    momentum_window_seconds: int = Field(default=180, ge=30, le=1800)
    min_momentum_span_seconds: int = Field(default=60, ge=10, le=1800)
    ema_fast_tau: float = Field(default=30, ge=1, le=600)
    ema_slow_tau: float = Field(default=120, ge=2, le=3600)
    baseline_window_seconds: int = Field(default=900, ge=60, le=3600)
    min_baseline_events: int = Field(default=5, ge=3, le=100)
    max_gap_seconds: int = Field(default=180, ge=10, le=1800)
    max_age_seconds: int = Field(default=300, ge=1, le=3600)
    future_skew_seconds: int = Field(default=2, ge=0, le=30)
    volume_z_threshold: float = Field(default=3.5, gt=0, le=50)
    min_count_change: int = Field(default=5, ge=1, le=10000)
    near_limit_pct: float = Field(default=0.15, gt=0, le=10)
    price_jump_pct: float = Field(default=0.2, gt=0, le=10)
    slope_threshold_pct_per_min: float = Field(default=0.02, gt=0, le=10)
    ema_spread_threshold_pct: float = Field(default=0.05, gt=0, le=10)
    cusum_k: float = Field(default=0.5, gt=0, le=5)
    cusum_h: float = Field(default=5, gt=1, le=100)
    return_noise_floor_pct_per_min: float = Field(default=0.05, gt=0, le=5)
    cooldown_seconds: int = Field(default=60, ge=0, le=3600)
    time_of_day_min_days: int = Field(default=3, ge=2, le=20)
    # Hybrid volume, liquidity, queue and historical confirmation thresholds.
    volume_percentile_threshold: float = Field(default=0.98, gt=0, le=1)
    volume_log_scale_floor: float = Field(default=0.1, gt=0, le=10)
    volume_cusum_k: float = Field(default=0.5, ge=0, le=10)
    volume_cusum_h: float = Field(default=8, gt=0, le=1000)
    min_notional_rial: float = Field(default=2000000000, ge=0, le=10 ** 16)
    min_trade_count: int = Field(default=5, ge=0, le=100000)
    illiquid_z_threshold: float = Field(default=4.5, gt=0, le=50)
    liquid_z_threshold: float = Field(default=3, gt=0, le=50)
    liquid_daily_notional_rial: float = Field(default=1000000000000, ge=0, le=10 ** 18)
    illiquid_daily_notional_rial: float = Field(default=100000000000, ge=0, le=10 ** 18)
    volume_cooldown_seconds: int = Field(default=900, ge=0, le=86400)
    escalation_z_increase: float = Field(default=2.5, gt=0, le=50)
    composite_gate_z: float = Field(default=1.5, ge=0, le=50)
    queue_change_ratio: float = Field(default=0.3, gt=0, le=1)
    queue_min_notional_rial: float = Field(default=2000000000, ge=0, le=10 ** 16)
    queue_trade_confirmation_ratio: float = Field(default=0.5, gt=0, le=1)
    cross_share_threshold: float = Field(default=0.95, gt=0, le=1)
    base_volume_fraction: float = Field(default=0.3, gt=0, le=10)
    history_days: int = Field(default=20, ge=3, le=60)

    @model_validator(mode='after')
    def validate_windows(self):
        ScanConfig(**self.model_dump())
        return self
