"""Upkeep in Home Assistant: talk to it, and see what it needs from you."""

from dataclasses import dataclass

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_TOKEN, CONF_URL, Platform
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers import issue_registry as ir
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from upkeepconnector import (
    Status,
    UpkeepAuthError,
    UpkeepClient,
    UpkeepError,
    UpkeepNotFoundError,
)

from .const import DOMAIN, LOGGER
from .coordinator import UpkeepCoordinator
from .devices import async_update_server
from .requests import UpkeepRequests, async_remove_stored

PLATFORMS = [
    Platform.BINARY_SENSOR,
    Platform.CONVERSATION,
    Platform.EVENT,
    Platform.SENSOR,
]

type UpkeepConfigEntry = ConfigEntry[UpkeepData]


@dataclass(slots=True)
class UpkeepData:
    """What a loaded entry uses."""

    requests: UpkeepRequests
    device_id: str
    """The server's device, which its coordinators are children of."""
    status: UpkeepCoordinator | None
    """None while the server is too old to have a status."""


async def async_setup_entry(hass: HomeAssistant, entry: UpkeepConfigEntry) -> bool:
    """Connect to an Upkeep server."""
    client = _client(hass, entry)
    requests = UpkeepRequests(hass, entry, client)
    status: Status | None = None
    try:
        await requests.async_start()
        try:
            status = await client.status()
            version = status.version
        except UpkeepNotFoundError:
            version = (await client.health()).version
    except UpkeepAuthError as err:
        raise ConfigEntryAuthFailed(
            translation_domain=DOMAIN, translation_key="invalid_auth"
        ) from err
    except UpkeepError as err:
        raise ConfigEntryNotReady(
            translation_domain=DOMAIN, translation_key="setup_failed"
        ) from err

    entry.runtime_data = UpkeepData(
        requests=requests,
        device_id=async_update_server(hass, entry, version),
        status=UpkeepCoordinator(hass, entry, client, status) if status else None,
    )
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    if entry.runtime_data.status is not None:
        entry.runtime_data.status.async_start()
        ir.async_delete_issue(hass, DOMAIN, _issue_id(entry))
    else:
        _async_wait_for_status(hass, entry, client)
    return True


@callback
def _async_wait_for_status(
    hass: HomeAssistant, entry: UpkeepConfigEntry, client: UpkeepClient
) -> None:
    """Ask the user to update Upkeep, and load its sensors once they have."""
    ir.async_create_issue(
        hass,
        DOMAIN,
        _issue_id(entry),
        is_fixable=False,
        severity=ir.IssueSeverity.WARNING,
        translation_key="no_status",
    )

    async def look() -> None:
        try:
            await client.status()
        except UpkeepError as err:
            LOGGER.debug("Upkeep still has no status: %s", err)
            return
        hass.config_entries.async_schedule_reload(entry.entry_id)

    @callback
    def changed() -> None:
        # Updating Upkeep restarts it, so the stream opens again afterwards
        if entry.runtime_data.requests.connected:
            entry.async_create_background_task(
                hass, look(), f"{DOMAIN} look for status"
            )

    entry.async_on_unload(entry.runtime_data.requests.async_add_listener(changed))


async def async_unload_entry(hass: HomeAssistant, entry: UpkeepConfigEntry) -> bool:
    """Disconnect from an Upkeep server."""
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        await entry.runtime_data.requests.async_stop()
    return unloaded


async def async_remove_entry(hass: HomeAssistant, entry: UpkeepConfigEntry) -> None:
    """Forget what was waiting, and revoke the token if the server is there to ask."""
    ir.async_delete_issue(hass, DOMAIN, _issue_id(entry))
    await async_remove_stored(hass, entry)
    try:
        await _client(hass, entry).revoke()
    except UpkeepError as err:
        LOGGER.warning(
            "Couldn't revoke Home Assistant's token. Remove it in Upkeep's Settings: %s",
            err,
        )


def _issue_id(entry: UpkeepConfigEntry) -> str:
    return f"no_status_{entry.entry_id}"


def _client(hass: HomeAssistant, entry: UpkeepConfigEntry) -> UpkeepClient:
    return UpkeepClient(
        async_get_clientsession(hass), entry.data[CONF_URL], entry.data[CONF_TOKEN]
    )
