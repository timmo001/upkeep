"""The devices and entities made from Upkeep's status, and how they follow it."""

from collections.abc import Generator
from typing import Any
from unittest.mock import patch

from homeassistant.config_entries import ConfigEntryState
from homeassistant.const import STATE_UNAVAILABLE
from homeassistant.core import Event, EventStateChangedData, HomeAssistant, callback
from homeassistant.helpers import (
    device_registry as dr,
    entity_registry as er,
    issue_registry as ir,
)
from homeassistant.helpers.event import async_track_state_change_event
from homeassistant.setup import async_setup_component
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.upkeep.diagnostics import async_get_config_entry_diagnostics

from .fake_upkeep import SERVER_ID, STATUS, FakeUpkeep

MACHINE = STATUS["machines"][0]
COORDINATOR = STATUS["coordinators"][0]


def item(item_id: str, **fields: Any) -> dict[str, Any]:
    """Return an open item."""
    return {
        "id": item_id,
        "kind": "decision",
        "urgent": False,
        "coordinator": "general",
        "area": "work",
        **fields,
    }


async def settle(
    hass: HomeAssistant, upkeep: FakeUpkeep, entity: str, state: str
) -> None:
    """Wait until an entity has a state."""
    await upkeep.until(lambda: value(hass, entity) == state)
    await hass.async_block_till_done()


def value(hass: HomeAssistant, entity: str) -> str | None:
    """Return an entity's state, or nothing when it isn't there."""
    state = hass.states.get(entity)
    return state.state if state else None


@pytest.fixture
def enable_all() -> Generator[None]:
    """Add the entities that are off by default as well."""
    with patch(
        "homeassistant.helpers.entity.Entity.entity_registry_enabled_default",
        new=True,
    ):
        yield


@pytest.mark.usefixtures("enable_all", "loaded")
async def test_entities(hass: HomeAssistant) -> None:
    """Every entity reads its own part of the status."""
    states = {
        state.entity_id: state.state
        for state in hass.states.async_all()
        if state.domain != "conversation"
    }
    assert states == {
        "binary_sensor.upkeep_general_coordinator_working": "on",
        "binary_sensor.upkeep_connected": "on",
        "binary_sensor.upkeep_needs_you_now": "off",
        "binary_sensor.upkeep_on_workshop_connected": "on",
        "event.upkeep_new_decision": "unknown",
        "sensor.upkeep_general_coordinator_agents_working": "2",
        "sensor.upkeep_general_coordinator_decisions_waiting": "1",
        "sensor.upkeep_agents_working": "3",
        "sensor.upkeep_automations_running": "1",
        "sensor.upkeep_decisions_waiting": "1",
        "sensor.upkeep_inbox_questions_waiting": "4",
        "sensor.upkeep_last_backup": "2026-12-01T03:00:00+00:00",
        "sensor.upkeep_on_workshop_agents_working": "3",
        "sensor.upkeep_on_workshop_automations_running": "1",
        "sensor.upkeep_personal_decisions_waiting": "1",
        "sensor.upkeep_work_decisions_waiting": "0",
    }


async def test_off_by_default(hass: HomeAssistant, loaded: MockConfigEntry) -> None:
    """The finer counts are there to turn on."""
    entries = er.async_entries_for_config_entry(er.async_get(hass), loaded.entry_id)
    assert {each.entity_id for each in entries if each.disabled} == {
        "sensor.upkeep_general_coordinator_agents_working",
        "sensor.upkeep_automations_running",
        "sensor.upkeep_on_workshop_automations_running",
        "sensor.upkeep_personal_decisions_waiting",
        "sensor.upkeep_work_decisions_waiting",
    }


async def test_devices(
    hass: HomeAssistant, upkeep: FakeUpkeep, loaded: MockConfigEntry
) -> None:
    """A machine is reached through the server, a coordinator is part of it, and versions follow."""
    registry = dr.async_get(hass)

    def device(name: str) -> dr.DeviceEntry:
        return next(
            each
            for each in dr.async_entries_for_config_entry(registry, loaded.entry_id)
            if each.name == name
        )

    server = device("Upkeep")
    assert (server.sw_version, server.configuration_url) == ("1.2.3", upkeep.url)
    machine = device("Upkeep on Workshop")
    assert (machine.model, machine.via_device_id) == ("Linux x64", server.id)
    child = registry.async_get_child_device_by_identifier(
        ("upkeep", f"{SERVER_ID}_coordinator_general"), loaded.entry_id
    )
    assert child
    assert (child.name, child.parent_device_id) == ("General coordinator", server.id)

    upkeep.change(version="1.3.0", machines=[{**MACHINE, "version": "1.3.0"}])
    await upkeep.until(lambda: device("Upkeep on Workshop").sw_version == "1.3.0")
    assert device("Upkeep").sw_version == "1.3.0"


async def test_machine_and_coordinator_come_and_go(
    hass: HomeAssistant, upkeep: FakeUpkeep, loaded: MockConfigEntry
) -> None:
    """Devices follow the lists without a reload, and come back when they do."""
    laptop = {**MACHINE, "id": "laptop", "name": "Laptop", "connected": False}
    other = {**COORDINATOR, "id": "home", "name": "Home", "working": False}
    upkeep.change(
        machines=[MACHINE, laptop], coordinators=[COORDINATOR, {**other, "agents": 1}]
    )
    connected = "binary_sensor.upkeep_on_laptop_connected"
    await settle(hass, upkeep, connected, "off")
    # Its own session is idle, but one of its agents isn't
    assert value(hass, "binary_sensor.upkeep_home_coordinator_working") == "on"
    upkeep.change(coordinators=[COORDINATOR, {**other, "agents": 0}])
    await settle(hass, upkeep, "binary_sensor.upkeep_home_coordinator_working", "off")

    upkeep.change(machines=[MACHINE], coordinators=[COORDINATOR])
    await upkeep.until(lambda: hass.states.get(connected) is None)
    await hass.async_block_till_done()
    assert hass.states.get("binary_sensor.upkeep_home_coordinator_working") is None
    registry = dr.async_get(hass)
    names = {
        each.name
        for each in dr.async_entries_for_config_entry(registry, loaded.entry_id)
    }
    assert "Upkeep on Laptop" not in names

    upkeep.change(machines=[MACHINE, laptop])
    await settle(hass, upkeep, connected, "off")


async def test_removed_while_off(
    hass: HomeAssistant, upkeep: FakeUpkeep, loaded: MockConfigEntry
) -> None:
    """A machine that left while Home Assistant was off is gone when it's back."""
    await hass.config_entries.async_unload(loaded.entry_id)
    upkeep.status["machines"] = []
    assert await hass.config_entries.async_setup(loaded.entry_id)
    await hass.async_block_till_done()
    assert hass.states.get("binary_sensor.upkeep_on_workshop_connected") is None


@pytest.mark.usefixtures("loaded")
async def test_needs_you(hass: HomeAssistant, upkeep: FakeUpkeep) -> None:
    """A permission or anything urgent needs you now."""
    needs_you = "binary_sensor.upkeep_needs_you_now"
    upkeep.change(open=[item("held_1"), item("held_2", kind="permission")])
    await settle(hass, upkeep, needs_you, "on")
    upkeep.change(open=[item("held_1")])
    await settle(hass, upkeep, needs_you, "off")
    upkeep.change(open=[item("held_3", urgent=True)])
    await settle(hass, upkeep, needs_you, "on")


@pytest.mark.usefixtures("loaded")
async def test_new_decision(hass: HomeAssistant, upkeep: FakeUpkeep) -> None:
    """Each new decision fires once, whatever its kind and even across a dropped stream."""
    fired: list[dict[str, Any]] = []

    @callback
    def note(event: Event[EventStateChangedData]) -> None:
        old, new = event.data["old_state"], event.data["new_state"]
        if new and old and new.attributes.get("event_type"):
            if old.state == STATE_UNAVAILABLE:
                # Coming back shows the last event again, not a new one
                return
            if old.attributes.get("id") != new.attributes["id"]:
                fired.append(dict(new.attributes))

    async_track_state_change_event(hass, "event.upkeep_new_decision", note)
    held = upkeep.status["open"]
    # The stream's own first document holds nothing new
    await upkeep.until(lambda: upkeep.status_stream.queues)

    secret = {"title": "Secret title", "summary": "Secret summary"}
    upkeep.change(
        open=[
            *held,
            item("held_2", kind="wiki-change", urgent=True, **secret),
            item("held_3", kind="brand-new", coordinator=None, area=None),
        ]
    )
    await upkeep.until(lambda: len(fired) == 2)
    assert [
        (
            each["event_type"],
            each["id"],
            each["urgent"],
            each["coordinator"],
            each["area"],
        )
        for each in fired
    ] == [
        ("wiki_change", "held_2", True, "general", "work"),
        ("other", "held_3", False, None, None),
    ]
    assert "Secret" not in str(hass.states.async_all())

    upkeep.fail["/api/home/events"] = 502
    upkeep.drop()
    await settle(hass, upkeep, "event.upkeep_new_decision", STATE_UNAVAILABLE)
    upkeep.change(open=[*upkeep.status["open"], item("held_4")])
    upkeep.fail.clear()
    await upkeep.until(lambda: any(each["id"] == "held_4" for each in fired))
    await hass.async_block_till_done()
    assert [each["id"] for each in fired][-1] == "held_4"
    assert sum(each["id"] == "held_2" for each in fired) == 1


@pytest.mark.usefixtures("loaded")
async def test_link_down(
    hass: HomeAssistant, upkeep: FakeUpkeep, caplog: pytest.LogCaptureFixture
) -> None:
    """Only Connected stays while the link is down, and it's logged once each way."""
    caplog.set_level("INFO")
    upkeep.fail |= {"/api/home/events": 502, "/api/requests/events": 502}
    upkeep.drop()
    await settle(hass, upkeep, "binary_sensor.upkeep_connected", "off")
    await settle(hass, upkeep, "conversation.upkeep", STATE_UNAVAILABLE)
    assert {
        state.state
        for state in hass.states.async_all()
        if state.entity_id
        not in ("binary_sensor.upkeep_connected", "conversation.home_assistant")
    } == {STATE_UNAVAILABLE}
    upkeep.fail.clear()
    await settle(hass, upkeep, "binary_sensor.upkeep_connected", "on")
    await settle(hass, upkeep, "sensor.upkeep_agents_working", "3")
    assert caplog.text.count("Lost the connection to Upkeep") == 1
    assert caplog.text.count("Connected to Upkeep again") == 1


@pytest.mark.usefixtures("loaded")
async def test_no_backup(hass: HomeAssistant, upkeep: FakeUpkeep) -> None:
    """There may be no good backup."""
    del upkeep.status["backup"]
    upkeep.change()
    await settle(hass, upkeep, "sensor.upkeep_last_backup", "unknown")


@pytest.mark.usefixtures("loaded")
async def test_inbox_unknown(hass: HomeAssistant, upkeep: FakeUpkeep) -> None:
    """Unknown to Upkeep, or an older server that says nothing, is never 0."""
    sensor = "sensor.upkeep_inbox_questions_waiting"
    upkeep.status["inboxQuestions"] = None
    upkeep.change()
    await settle(hass, upkeep, sensor, STATE_UNAVAILABLE)
    upkeep.status["inboxQuestions"] = 0
    upkeep.change()
    await settle(hass, upkeep, sensor, "0")
    del upkeep.status["inboxQuestions"]
    upkeep.change()
    await settle(hass, upkeep, sensor, STATE_UNAVAILABLE)


@pytest.mark.usefixtures("loaded")
async def test_project(hass: HomeAssistant, upkeep: FakeUpkeep) -> None:
    """The decisions count carries the project of the one shown first."""
    sensor = "sensor.upkeep_decisions_waiting"

    def told() -> dict[str, Any]:
        state = hass.states.get(sensor)
        assert state
        return {
            key: value
            for key, value in state.attributes.items()
            if key in ("project", "colour")
        }

    # An older server says nothing, and one works as before
    assert value(hass, sensor) == "1"
    assert told() == {}

    for sent, expected in (
        (
            {"name": "kettle", "colour": [0, 255, 190]},
            {"project": "kettle", "colour": (0, 255, 190)},
        ),
        # A project with no lamp colour
        ({"name": "General"}, {"project": "General"}),
    ):
        upkeep.status["project"] = sent
        upkeep.change()
        await upkeep.until(lambda want=expected: told() == want)

    upkeep.status["open"] = []
    del upkeep.status["project"]
    upkeep.change()
    await settle(hass, upkeep, sensor, "0")
    assert told() == {}


async def test_update_by_hand(
    hass: HomeAssistant, upkeep: FakeUpkeep, loaded: MockConfigEntry
) -> None:
    """Home Assistant's own action reads the status again."""
    await async_setup_component(hass, "homeassistant", {})
    upkeep.status["working"] = {"agents": 9, "runs": 0}
    update = {"entity_id": "sensor.upkeep_agents_working"}
    await hass.services.async_call(
        "homeassistant", "update_entity", update, blocking=True
    )
    assert value(hass, "sensor.upkeep_agents_working") == "9"
    upkeep.fail["/api/home/status"] = 502
    await loaded.runtime_data.status.async_refresh()
    assert value(hass, "sensor.upkeep_agents_working") == "9"


async def test_server_without_status(
    hass: HomeAssistant, upkeep: FakeUpkeep, entry: MockConfigEntry
) -> None:
    """An older server only gets the agent and a repair, until it's updated."""
    upkeep.has_status = False
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    assert {state.entity_id for state in hass.states.async_all()} == {
        "conversation.home_assistant",
        "conversation.upkeep",
    }
    issues = ir.async_get(hass)
    issue_id = f"no_status_{entry.entry_id}"
    assert issues.async_get_issue("upkeep", issue_id)
    diagnostics = await async_get_config_entry_diagnostics(hass, entry)
    assert diagnostics["status"] is None

    # A restart that changes nothing leaves it as it is
    upkeep.drop()
    await upkeep.until(lambda: len(upkeep.caught_up_from) == 2)
    await hass.async_block_till_done(wait_background_tasks=False)
    assert issues.async_get_issue("upkeep", issue_id)

    upkeep.has_status = True
    upkeep.drop()
    await settle(hass, upkeep, "sensor.upkeep_agents_working", "3")
    assert not issues.async_get_issue("upkeep", issue_id)
    assert entry.state is ConfigEntryState.LOADED


async def test_diagnostics(
    hass: HomeAssistant, upkeep: FakeUpkeep, loaded: MockConfigEntry
) -> None:
    """Diagnostics hold counts, and nothing that names or reaches anything."""
    diagnostics = await async_get_config_entry_diagnostics(hass, loaded)
    assert diagnostics["status"]["open"] == {"decision": 1}
    assert diagnostics["requests"] == {"connected": True, "waiting": 0}
    text = str(diagnostics).lower()
    for private in (
        "first-token",
        upkeep.url,
        "workshop",
        "general",
        "held_1",
        SERVER_ID,
    ):
        assert private not in text
