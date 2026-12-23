"""Pairing, signing in again, reconfiguring, discovery and options."""

from collections.abc import Generator
from ipaddress import ip_address
from typing import Any
from unittest.mock import AsyncMock, patch

from homeassistant.config_entries import SOURCE_IGNORE, SOURCE_USER, SOURCE_ZEROCONF
from homeassistant.const import CONF_TIMEOUT, CONF_TOKEN, CONF_URL
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.helpers.service_info.zeroconf import ZeroconfServiceInfo
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry
from upkeepconnector import UpkeepClient
from yarl import URL

from custom_components.upkeep.const import DOMAIN

from .fake_upkeep import CODE, LIGHT_CODE, SERVER_ID, WORKER_CODE, FakeUpkeep

ANNOUNCED = "https://upkeep.example.com"


@pytest.fixture
def setup_entry() -> Generator[AsyncMock]:
    """Leave entries that aren't on the stand-in's own address alone."""
    with patch("custom_components.upkeep.async_setup_entry", return_value=True) as mock:
        yield mock


@pytest.fixture
def announced(upkeep: FakeUpkeep, setup_entry: AsyncMock) -> Generator[list[Any]]:
    """Reach the stand-in at the HTTPS address it announces, noting each token sent there."""
    tokens: list[Any] = []

    def client(session: Any, url: str, token: str | None = None) -> UpkeepClient:
        if url == ANNOUNCED:
            tokens.append(token)
        return UpkeepClient(session, upkeep.url if url == ANNOUNCED else url, token)

    with patch("custom_components.upkeep.config_flow.UpkeepClient", client):
        yield tokens


def announcement(
    server_id: str | None = SERVER_ID, url: str | None = ANNOUNCED
) -> ZeroconfServiceInfo:
    """Return what Upkeep announces."""
    properties = {"id": server_id, "url": url, "version": "1.2.3"}
    return ZeroconfServiceInfo(
        ip_address=ip_address("192.0.2.1"),
        ip_addresses=[ip_address("192.0.2.1")],
        port=80,
        hostname="upkeep.example.com.",
        type="_upkeep._tcp.local.",
        name="Upkeep._upkeep._tcp.local.",
        properties={key: value for key, value in properties.items() if value},
    )


async def start(hass: HomeAssistant, source: str, data: Any = None) -> Any:
    """Start a flow."""
    return await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": source}, data=data
    )


async def fill_in(hass: HomeAssistant, result: Any, **user_input: str) -> Any:
    """Fill in a flow's form."""
    return await hass.config_entries.flow.async_configure(result["flow_id"], user_input)


async def test_pairing(hass: HomeAssistant, upkeep: FakeUpkeep) -> None:
    """An address and a code make an entry."""
    result = await start(hass, SOURCE_USER)
    assert (result["type"], result["step_id"]) == (FlowResultType.FORM, "user")
    result = await fill_in(hass, result, url=f" {upkeep.url}/ ")
    assert (result["type"], result["step_id"]) == (FlowResultType.FORM, "pair")
    assert result["description_placeholders"] == {"url": upkeep.url}
    result = await fill_in(hass, result, code=f" {CODE} ")
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == "Upkeep"
    assert result["data"] == {CONF_URL: upkeep.url, CONF_TOKEN: "token-1"}
    assert result["result"].unique_id == SERVER_ID
    assert upkeep.pairings == [
        {"code": CODE, "name": "Home Assistant", "scopes": ["home-assistant"]}
    ]


@pytest.mark.parametrize(
    ("address", "broken", "error"),
    [
        ("ftp://example.com", {}, "invalid_url"),
        ("{host}", {}, "cannot_connect_https"),
        ("http://{host}", {"fail": {"/api/health": 500}}, "cannot_connect"),
        ("http://{host}", {"id": None}, "update_upkeep"),
    ],
)
async def test_address_errors(
    hass: HomeAssistant,
    upkeep: FakeUpkeep,
    address: str,
    broken: dict[str, Any],
    error: str,
) -> None:
    """Each problem with an address says so, and can be put right."""
    result = await start(hass, SOURCE_USER)
    with upkeep.broken(**broken):
        result = await fill_in(
            hass, result, url=address.format(host=URL(upkeep.url).authority)
        )
    assert result["errors"] == {"base": error}
    result = await fill_in(hass, result, url=upkeep.url)
    assert result["step_id"] == "pair"


@pytest.mark.parametrize(
    ("code", "broken", "error"),
    [
        ("WRONG", {}, "invalid_code"),
        ("  ", {}, "invalid_code"),
        (LIGHT_CODE, {}, "wrong_kind"),
        # A server that makes the token first
        (LIGHT_CODE, {"checks_scopes": False}, "wrong_kind"),
        (WORKER_CODE, {"checks_scopes": False}, "wrong_kind_token_left"),
        (CODE, {"fail": {"/api/pairing/complete": 500}}, "cannot_connect"),
    ],
)
async def test_code_errors(
    hass: HomeAssistant,
    upkeep: FakeUpkeep,
    code: str,
    broken: dict[str, Any],
    error: str,
) -> None:
    """Each problem with a code says so, leaves no token it can revoke, and can be put right."""
    result = await fill_in(hass, await start(hass, SOURCE_USER), url=upkeep.url)
    with upkeep.broken(**broken):
        result = await fill_in(hass, result, code=code)
    assert result["errors"] == {"base": error}
    assert "light" not in upkeep.tokens.values()
    result = await fill_in(hass, result, code=CODE)
    assert result["type"] is FlowResultType.CREATE_ENTRY


@pytest.mark.parametrize("call", ["health", "pair"])
async def test_unexpected_errors(
    hass: HomeAssistant, upkeep: FakeUpkeep, call: str
) -> None:
    """A mistake of ours is logged, and doesn't end the flow."""
    result = await start(hass, SOURCE_USER)
    if call == "pair":
        result = await fill_in(hass, result, url=upkeep.url)
    answer = {"url": upkeep.url} if call == "health" else {"code": CODE}
    with patch.object(UpkeepClient, call, side_effect=RuntimeError):
        result = await fill_in(hass, result, **answer)
    assert result["errors"] == {"base": "unknown"}
    assert not (await fill_in(hass, result, **answer)).get("errors")


async def test_same_server_again(
    hass: HomeAssistant, upkeep: FakeUpkeep, setup_entry: AsyncMock
) -> None:
    """Typing another address for a server that's set up leaves the saved one alone."""
    entry = MockConfigEntry(
        domain=DOMAIN,
        unique_id=SERVER_ID,
        data={CONF_URL: "https://old.example.com", CONF_TOKEN: "first-token"},
    )
    entry.add_to_hass(hass)
    result = await fill_in(hass, await start(hass, SOURCE_USER), url=upkeep.url)
    assert result["reason"] == "already_configured"
    assert entry.data[CONF_URL] == "https://old.example.com"


async def test_reauth(
    hass: HomeAssistant, upkeep: FakeUpkeep, loaded: MockConfigEntry
) -> None:
    """Signing in again swaps the token, then revokes the old one."""
    result = await loaded.start_reauth_flow(hass)
    assert result["step_id"] == "reauth_confirm"
    result = await fill_in(hass, result, code="WRONG")
    assert result["errors"] == {"base": "invalid_code"}
    assert "first-token" in upkeep.tokens
    result = await fill_in(hass, result, code=CODE)
    await hass.async_block_till_done()
    assert result["reason"] == "reauth_successful"
    assert loaded.data == {CONF_URL: upkeep.url, CONF_TOKEN: "token-2"}
    assert list(upkeep.tokens) == ["token-2"]
    assert not hass.config_entries.flow.async_progress()


async def test_reauth_token_already_gone(
    hass: HomeAssistant, upkeep: FakeUpkeep, entry: MockConfigEntry
) -> None:
    """A token the user removed in Upkeep needs no revoking, and starts this itself."""
    upkeep.tokens.clear()
    await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    (flow,) = hass.config_entries.flow.async_progress()
    assert flow["step_id"] == "reauth_confirm"
    result = await fill_in(hass, flow, code=CODE)
    await hass.async_block_till_done()
    assert result["reason"] == "reauth_successful"
    assert list(upkeep.tokens) == ["token-1"]


async def test_reauth_another_server(
    hass: HomeAssistant, upkeep: FakeUpkeep, loaded: MockConfigEntry
) -> None:
    """The code isn't sent to a server that isn't the one that was set up."""
    result = await loaded.start_reauth_flow(hass)
    upkeep.id = "srv_other"
    result = await fill_in(hass, result, code=CODE)
    assert result["reason"] == "wrong_server"
    assert upkeep.pairings == []


async def test_reconfigure(
    hass: HomeAssistant,
    upkeep: FakeUpkeep,
    loaded: MockConfigEntry,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A new address is paired with, and a token that can't be revoked isn't held against it."""
    result = await loaded.start_reconfigure_flow(hass)
    assert result["step_id"] == "reconfigure"
    result = await fill_in(hass, result, url="nope://", code=CODE)
    assert result["errors"] == {"base": "invalid_url"}
    upkeep.fail["/api/tokens/self"] = 500
    result = await fill_in(hass, result, url=f"{upkeep.url}/", code=CODE)
    await hass.async_block_till_done()
    assert result["reason"] == "reconfigure_successful"
    assert loaded.data == {CONF_URL: upkeep.url, CONF_TOKEN: "token-1"}
    assert "Couldn't revoke the old token" in caplog.text
    assert "first-token" not in caplog.text


async def test_discovery(
    hass: HomeAssistant, upkeep: FakeUpkeep, announced: list[Any]
) -> None:
    """A new server's own address is shown before a code is typed."""
    result = await start(hass, SOURCE_ZEROCONF, announcement())
    assert result["step_id"] == "pair"
    assert result["description_placeholders"] == {"url": ANNOUNCED}
    result = await fill_in(hass, result, code=CODE)
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_URL] == ANNOUNCED
    again = await start(hass, SOURCE_ZEROCONF, announcement())
    assert again["reason"] == "already_configured"


@pytest.mark.parametrize(
    ("info", "broken", "reason"),
    [
        (announcement(server_id=None), {}, "invalid_discovery"),
        (announcement(url=None), {}, "invalid_discovery"),
        (announcement(url="http://upkeep.example.com"), {}, "invalid_discovery"),
        (announcement(), {"fail": {"/api/health": 500}}, "cannot_connect"),
        (announcement(), {"id": None}, "update_upkeep"),
        (announcement(), {"id": "srv_other"}, "wrong_server"),
    ],
)
async def test_discovery_refused(
    hass: HomeAssistant,
    upkeep: FakeUpkeep,
    announced: list[Any],
    info: ZeroconfServiceInfo,
    broken: dict[str, Any],
    reason: str,
) -> None:
    """An announcement that isn't an Upkeep at that address goes no further."""
    with upkeep.broken(**broken):
        result = await start(hass, SOURCE_ZEROCONF, info)
    assert result["reason"] == reason


async def test_known_server_announces_an_address(
    hass: HomeAssistant,
    upkeep: FakeUpkeep,
    entry: MockConfigEntry,
    announced: list[Any],
) -> None:
    """A saved address only changes, and is only sent the token, once the user confirms."""
    result = await start(hass, SOURCE_ZEROCONF, announcement())
    assert (result["type"], result["step_id"]) == (FlowResultType.FORM, "new_address")
    assert result["description_placeholders"] == {
        "name": "Upkeep",
        "old_url": upkeep.url,
        "new_url": ANNOUNCED,
    }
    assert entry.data[CONF_URL] == upkeep.url
    assert announced == []

    upkeep.fail["/api/health"] = 500
    result = await fill_in(hass, result)
    assert result["errors"] == {"base": "cannot_connect"}
    assert entry.data[CONF_URL] == upkeep.url

    upkeep.fail.clear()
    result = await fill_in(hass, result)
    assert result["reason"] == "address_updated"
    assert entry.data == {CONF_URL: ANNOUNCED, CONF_TOKEN: "first-token"}
    assert set(announced) == {None}


async def test_known_server_impersonated(
    hass: HomeAssistant,
    upkeep: FakeUpkeep,
    entry: MockConfigEntry,
    announced: list[Any],
) -> None:
    """Confirming an address where another server answers changes nothing."""
    result = await start(hass, SOURCE_ZEROCONF, announcement())
    upkeep.id = "srv_other"
    result = await fill_in(hass, result)
    assert result["reason"] == "wrong_server"
    assert entry.data[CONF_URL] == upkeep.url


async def test_ignoring_an_address_keeps_the_entry(
    hass: HomeAssistant,
    upkeep: FakeUpkeep,
    entry: MockConfigEntry,
    announced: list[Any],
) -> None:
    """Ignoring a known server's new address doesn't replace its entry."""
    result = await start(hass, SOURCE_ZEROCONF, announcement())
    flow = hass.config_entries.flow.async_get(result["flow_id"])
    await start(
        hass,
        SOURCE_IGNORE,
        {"unique_id": flow["context"]["unique_id"], "title": "Upkeep"},
    )
    assert hass.config_entries.async_get_entry(entry.entry_id) is entry
    result = await start(hass, SOURCE_ZEROCONF, announcement())
    assert result["reason"] == "already_configured"


async def test_options(
    hass: HomeAssistant, upkeep: FakeUpkeep, loaded: MockConfigEntry
) -> None:
    """The time to wait can be changed, and the form says its range."""
    result = await hass.config_entries.options.async_init(loaded.entry_id)
    assert result["description_placeholders"] == {"min": "5", "max": "120"}
    result = await hass.config_entries.options.async_configure(
        result["flow_id"], {CONF_TIMEOUT: 30}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert loaded.options == {CONF_TIMEOUT: 30}
