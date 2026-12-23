"""Upkeep in Home Assistant: talk to it, and see what it needs from you."""

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_TOKEN, CONF_URL
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from upkeepconnector import (
    UpkeepAuthError,
    UpkeepClient,
    UpkeepError,
    UpkeepNotFoundError,
)

from .const import DOMAIN, LOGGER

type UpkeepConfigEntry = ConfigEntry[UpkeepClient]


async def async_setup_entry(hass: HomeAssistant, entry: UpkeepConfigEntry) -> bool:
    """Connect to an Upkeep server."""
    client = _client(hass, entry)
    try:
        await client.status()
    except UpkeepNotFoundError:
        LOGGER.debug("This Upkeep has no status yet")
    except UpkeepAuthError as err:
        raise ConfigEntryAuthFailed(
            translation_domain=DOMAIN, translation_key="invalid_auth"
        ) from err
    except UpkeepError as err:
        raise ConfigEntryNotReady(
            translation_domain=DOMAIN, translation_key="setup_failed"
        ) from err
    entry.runtime_data = client
    return True


async def async_unload_entry(hass: HomeAssistant, entry: UpkeepConfigEntry) -> bool:
    """Disconnect from an Upkeep server."""
    return True


async def async_remove_entry(hass: HomeAssistant, entry: UpkeepConfigEntry) -> None:
    """Revoke the entry's token, if the server is there to ask."""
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
