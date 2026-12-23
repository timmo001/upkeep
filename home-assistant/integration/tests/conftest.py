"""A stand-in Upkeep, and an entry already paired with it."""

from collections.abc import AsyncGenerator
from unittest.mock import patch

from aiohttp.test_utils import TestServer
from homeassistant.const import CONF_TIMEOUT, CONF_TOKEN, CONF_URL
from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.upkeep.const import DOMAIN

from .fake_upkeep import SERVER_ID, FakeUpkeep


@pytest.fixture(autouse=True)
async def upkeep_loads(hass: HomeAssistant, enable_custom_integrations: None) -> None:
    """Let Home Assistant load the integration, without its real zeroconf."""
    hass.config.components.add("zeroconf")
    assert await async_setup_component(hass, "homeassistant", {})


@pytest.fixture
async def upkeep(socket_enabled: None) -> AsyncGenerator[FakeUpkeep]:
    """Run a stand-in Upkeep, and reconnect to it without waiting long."""
    fake = FakeUpkeep()
    async with TestServer(fake.app) as server:
        fake.url = str(server.make_url("")).rstrip("/")
        with patch("custom_components.upkeep.link.RECONNECT_MIN", 0.01):
            yield fake
            fake.answer_requests.set()
            fake.drop()


@pytest.fixture
def entry(hass: HomeAssistant, upkeep: FakeUpkeep) -> MockConfigEntry:
    """Return an entry paired with the stand-in, not set up yet."""
    entry = MockConfigEntry(
        domain=DOMAIN,
        title="Upkeep",
        unique_id=SERVER_ID,
        data={CONF_URL: upkeep.url, CONF_TOKEN: "first-token"},
        options={CONF_TIMEOUT: 5},
    )
    entry.add_to_hass(hass)
    return entry


@pytest.fixture
async def loaded(hass: HomeAssistant, entry: MockConfigEntry) -> MockConfigEntry:
    """Return the entry once it's set up."""
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry
