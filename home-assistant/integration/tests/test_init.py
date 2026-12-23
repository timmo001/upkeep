"""Setting up, unloading and removing an entry."""

from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from .fake_upkeep import FakeUpkeep


async def test_unload_and_remove(
    hass: HomeAssistant, upkeep: FakeUpkeep, loaded: MockConfigEntry
) -> None:
    """Unloading keeps the token, and removing revokes it."""
    assert loaded.state is ConfigEntryState.LOADED
    assert await hass.config_entries.async_unload(loaded.entry_id)
    assert "first-token" in upkeep.tokens
    await hass.config_entries.async_remove(loaded.entry_id)
    assert upkeep.tokens == {}


async def test_remove_without_the_server(
    hass: HomeAssistant,
    upkeep: FakeUpkeep,
    loaded: MockConfigEntry,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """An entry can be removed while Upkeep is off, which says what's left to do."""
    upkeep.fail["/api/tokens/self"] = 502
    await hass.config_entries.async_remove(loaded.entry_id)
    assert not hass.config_entries.async_entries("upkeep")
    assert "Remove it in Upkeep's Settings" in caplog.text


async def test_not_ready(
    hass: HomeAssistant, upkeep: FakeUpkeep, entry: MockConfigEntry
) -> None:
    """A server that isn't there yet is tried again, in words of its own."""
    upkeep.fail["/api/requests/events"] = 502
    upkeep.fail["/api/home/status"] = 502
    await hass.config_entries.async_setup(entry.entry_id)
    assert entry.state is ConfigEntryState.SETUP_RETRY
    assert entry.error_reason_translation_key == "setup_failed"
