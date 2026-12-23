"""Keeps a stream from Upkeep open for as long as an entry is loaded."""

import asyncio
from collections.abc import AsyncGenerator, Callable
from math import inf

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_TOKEN
from homeassistant.core import HomeAssistant, callback
from upkeepconnector import UpkeepAuthError, UpkeepConnectionError, UpkeepError

from .const import LOGGER

# How long to wait before connecting again, doubled each time until a stream has
# stayed open for the longest of them
RECONNECT_MIN = 1
RECONNECT_MAX = 60


@callback
def async_start_reauth(hass: HomeAssistant, entry: ConfigEntry, token: str) -> None:
    """Ask the user to pair again, unless the refused token was already replaced."""
    if entry.data[CONF_TOKEN] == token:
        entry.async_start_reauth(hass)


async def async_follow[T](
    hass: HomeAssistant,
    entry: ConfigEntry,
    connect: Callable[[Callable[[], None]], AsyncGenerator[T]],
    *,
    opened: Callable[[], None],
    received: Callable[[T], None],
    dropped: Callable[[UpkeepError], None],
) -> None:
    """Follow a stream until it's cancelled, connecting again each time it ends.

    A refused token stops it, as only pairing again helps, which reloads the
    entry. Anything else, including the server ending the stream, is tried
    again, soon only after a stream that lasted: something in between can open
    one and end it at once, every time.
    """
    token = entry.data[CONF_TOKEN]
    delay: float = RECONNECT_MIN
    opened_at = inf

    def connected() -> None:
        nonlocal opened_at
        opened_at = hass.loop.time()
        opened()

    while True:
        opened_at = inf
        try:
            async for item in connect(connected):
                received(item)
            dropped(UpkeepConnectionError("Upkeep ended the stream"))
        except UpkeepAuthError as err:
            dropped(err)
            async_start_reauth(hass, entry, token)
            return
        except UpkeepError as err:
            LOGGER.debug("Lost a stream from Upkeep: %s", err)
            dropped(err)
        if hass.loop.time() - opened_at >= RECONNECT_MAX:
            delay = RECONNECT_MIN
        await asyncio.sleep(delay)
        delay = min(delay * 2, RECONNECT_MAX)
