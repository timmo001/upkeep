"""Upkeep in Home Assistant: talk to it, and see what it needs from you."""

from dataclasses import dataclass

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_TOKEN, CONF_URL, Platform
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from upkeepconnector import UpkeepAuthError, UpkeepClient, UpkeepError

from .const import DOMAIN, LOGGER
from .entity import server_identifier
from .requests import UpkeepRequests, async_remove_stored

PLATFORMS = [Platform.CONVERSATION]

type UpkeepConfigEntry = ConfigEntry[UpkeepData]


@dataclass(slots=True)
class UpkeepData:
    """What a loaded entry uses."""

    requests: UpkeepRequests


async def async_setup_entry(hass: HomeAssistant, entry: UpkeepConfigEntry) -> bool:
    """Connect to an Upkeep server."""
    client = _client(hass, entry)
    requests = UpkeepRequests(hass, entry, client)
    try:
        version = (await client.health()).version
        await requests.async_start()
    except UpkeepAuthError as err:
        raise ConfigEntryAuthFailed(
            translation_domain=DOMAIN, translation_key="invalid_auth"
        ) from err
    except UpkeepError as err:
        raise ConfigEntryNotReady(
            translation_domain=DOMAIN, translation_key="setup_failed"
        ) from err

    dr.async_get(hass).async_get_or_create(
        config_entry_id=entry.entry_id,
        identifiers={server_identifier(entry)},
        name=entry.title,
        manufacturer="Upkeep",
        entry_type=dr.DeviceEntryType.SERVICE,
        configuration_url=entry.data[CONF_URL],
        sw_version=version,
    )
    entry.runtime_data = UpkeepData(requests)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: UpkeepConfigEntry) -> bool:
    """Disconnect from an Upkeep server."""
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        await entry.runtime_data.requests.async_stop()
    return unloaded


async def async_remove_entry(hass: HomeAssistant, entry: UpkeepConfigEntry) -> None:
    """Forget what was waiting, and revoke the token if the server is there to ask."""
    await async_remove_stored(hass, entry)
    try:
        await _client(hass, entry).revoke()
    except UpkeepError as err:
        LOGGER.warning(
            "Couldn't revoke Home Assistant's token. Remove it in Upkeep's Settings: %s",
            err,
        )


def _client(hass: HomeAssistant, entry: UpkeepConfigEntry) -> UpkeepClient:
    return UpkeepClient(
        async_get_clientsession(hass), entry.data[CONF_URL], entry.data[CONF_TOKEN]
    )
