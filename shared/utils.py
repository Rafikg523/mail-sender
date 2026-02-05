import time


def now_ms() -> int:
    return int(time.time() * 1000)


def campaign_queue_key(campaign_id: int) -> str:
    return f"campaign:{campaign_id}:queue"


def campaign_state_key(campaign_id: int) -> str:
    return f"campaign:{campaign_id}:state"


def campaign_events_key(campaign_id: int) -> str:
    return f"campaign:{campaign_id}:events"


def schedule_zset_key() -> str:
    return "campaigns:schedule"
