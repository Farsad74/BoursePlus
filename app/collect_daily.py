"""Run session collection or daily retention maintenance from cPanel Cron Jobs."""

import asyncio
import signal

from dotenv import load_dotenv
from app.core.config import data_directory, ENV_FILE
from app.services.collector import Collector
from app.services.market_session import session_status


async def run():
    collector = Collector(data_directory(), shared_settings=True, managed=True)
    collector.purge_expired()
    session = session_status(collector.now())
    if not session['active']:
        return

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    try:
        async with collector.lifespan(None):
            try:
                await asyncio.wait_for(stop.wait(), timeout=session['seconds_remaining'])
            except asyncio.TimeoutError:
                pass
    finally:
        collector.purge_expired()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)


def main():
    import fcntl

    load_dotenv(ENV_FILE)
    root = data_directory()
    root.mkdir(parents=True, exist_ok=True)
    with (root / 'collector.lock').open('a+b') as lock_file:
        try:
            fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        asyncio.run(run())


if __name__ == '__main__':
    main()
