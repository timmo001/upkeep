"""Diagnostics: counts and versions only.

The token, the address, names and ids stay out, as an id can be a machine's
name.
"""

from collections import Counter
from typing import Any

from homeassistant.core import HomeAssistant

from . import UpkeepConfigEntry


async def async_get_config_entry_diagnostics(
    hass: HomeAssistant, entry: UpkeepConfigEntry
) -> dict[str, Any]:
    """Return what the integration last heard from Upkeep."""
    data = entry.runtime_data
    diagnostics: dict[str, Any] = {
        "options": dict(entry.options),
        "requests": {
            "connected": data.requests.connected,
            "waiting": data.requests.waiting,
        },
        "status": None,
    }
    if data.status is not None:
        status = data.status.data
        diagnostics["status"] = {
            "connected": data.status.connected,
            "version": status.version,
            "open": dict(Counter(each.kind for each in status.open)),
            "urgent": sum(each.urgent for each in status.open),
            "agents": status.agents,
            "runs": status.runs,
            "has_backup": status.backup is not None,
            "machines": [
                {
                    "version": each.version,
                    "os": each.os,
                    "arch": each.arch,
                    "connected": each.connected,
                    "agents": each.agents,
                    "runs": each.runs,
                }
                for each in status.machines
            ],
            "coordinators": [
                {"working": each.working, "agents": each.agents}
                for each in status.coordinators
            ],
        }
    return diagnostics
