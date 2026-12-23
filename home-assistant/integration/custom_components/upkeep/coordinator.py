"""Follows Upkeep's status: what's waiting, what's running, and where."""

from typing import override

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed
from upkeepconnector import Status, UpkeepClient, UpkeepError

from .const import DOMAIN, LOGGER
from .devices import async_update_devices
from .link import async_follow


class UpkeepCoordinator(DataUpdateCoordinator[Status]):
    """Holds the newest status, which Upkeep sends whole on each change."""

    config_entry: ConfigEntry

    def __init__(
        self,
        hass: HomeAssistant,
        entry: ConfigEntry,
        client: UpkeepClient,
        status: Status,
    ) -> None:
        """Start from a status that was just read."""
        super().__init__(hass, LOGGER, config_entry=entry, name=DOMAIN)
        self._client = client
        self.data = status
        self.connected = True
        async_update_devices(hass, entry, status)

    @callback
    def async_start(self) -> None:
        """Follow the status until the entry is unloaded."""
        self.config_entry.async_create_background_task(
            self.hass,
            async_follow(
                self.hass,
                self.config_entry,
                self._client.statuses,
                opened=lambda: None,
                received=self._async_received,
                dropped=self._async_dropped,
            ),
            f"{DOMAIN} status",
        )

    @override
    async def _async_update_data(self) -> Status:
        """Read the status, for someone who asks for an update by hand."""
        try:
            return await self._client.status()
        except UpkeepError as err:
            raise UpdateFailed(
                translation_domain=DOMAIN, translation_key="setup_failed"
            ) from err

    @callback
    def _async_received(self, status: Status) -> None:
        if not self.connected:
            LOGGER.info("Connected to Upkeep again")
        self.connected = True
        async_update_devices(self.hass, self.config_entry, status)
        self.async_set_updated_data(status)

    @callback
    def _async_dropped(self, err: UpkeepError) -> None:
        if not self.connected:
            return
        LOGGER.info("Lost the connection to Upkeep: %s", err)
        self.connected = False
        self.async_update_listeners()
