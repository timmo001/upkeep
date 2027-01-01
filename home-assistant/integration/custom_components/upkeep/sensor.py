"""Counts of what's waiting and what's running, and when the last backup was."""

from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any, override

from homeassistant.components.sensor import (
    SensorDeviceClass,
    SensorEntity,
    SensorEntityDescription,
    SensorStateClass,
)
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from upkeepconnector import Coordinator, Machine, Status

from . import UpkeepConfigEntry
from .entity import (
    UpkeepEntity,
    async_add_each,
    coordinator_parts,
    machine_parts,
    server_device,
    whole,
)

# Everything comes over one stream
PARALLEL_UPDATES = 0


@dataclass(frozen=True, kw_only=True)
class UpkeepSensorDescription[T](SensorEntityDescription):
    """A sensor, and how to read it."""

    value: Callable[[T], int | datetime | None]
    attributes: Callable[[T], dict[str, Any]] | None = None


def _count[T](
    key: str, value: Callable[[T], int | None], *, enabled: bool = True
) -> UpkeepSensorDescription[T]:
    """Describe a count, whose unit is in the translations."""
    return UpkeepSensorDescription(
        key=key,
        translation_key=key,
        state_class=SensorStateClass.MEASUREMENT,
        entity_registry_enabled_default=enabled,
        value=value,
    )


def _in_area(area: str) -> Callable[[Status], int]:
    """Count the open items in an area."""
    return lambda status: sum(each.area == area for each in status.open)


def _project(status: Status) -> dict[str, Any]:
    """Name the project of the decision shown first, and its lamp colour."""
    if (project := status.project) is None:
        return {}
    if project.colour is None:
        return {"project": project.name}
    return {"project": project.name, "colour": project.colour}


SERVER: tuple[UpkeepSensorDescription[Status], ...] = (
    replace(_count("decisions", lambda status: len(status.open)), attributes=_project),
    _count("personal_decisions", _in_area("personal"), enabled=False),
    _count("work_decisions", _in_area("work"), enabled=False),
    _count("inbox_questions", lambda status: status.inbox_questions),
    _count("agents", lambda status: status.agents),
    _count("runs", lambda status: status.runs, enabled=False),
    UpkeepSensorDescription(
        key="backup",
        translation_key="backup",
        device_class=SensorDeviceClass.TIMESTAMP,
        entity_category=EntityCategory.DIAGNOSTIC,
        value=lambda status: status.backup,
    ),
)

MACHINE: tuple[UpkeepSensorDescription[Machine], ...] = (
    _count("agents", lambda machine: machine.agents),
    _count("runs", lambda machine: machine.runs, enabled=False),
)

COORDINATOR_AGENTS: UpkeepSensorDescription[Coordinator] = _count(
    "agents", lambda coordinator: coordinator.agents, enabled=False
)


def _coordinator_decisions(coordinator_id: str) -> UpkeepSensorDescription[Status]:
    """Describe the count of a coordinator's decisions, which the open items hold."""
    return _count(
        "decisions",
        lambda status: sum(each.coordinator == coordinator_id for each in status.open),
    )


async def async_setup_entry(
    hass: HomeAssistant,
    entry: UpkeepConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the sensors, and those of machines and coordinators as they come."""
    coordinator = entry.runtime_data.status
    if coordinator is None:
        return
    server_id = entry.runtime_data.device_id

    async_add_entities(
        UpkeepSensor(coordinator, description, server_device(entry), whole)
        for description in SERVER
    )

    def machine(machine_id: str) -> list[UpkeepSensor[Machine]]:
        device, pick = machine_parts(entry, machine_id)
        return [
            UpkeepSensor(coordinator, description, device, pick)
            for description in MACHINE
        ]

    def one_coordinator(
        coordinator_id: str,
    ) -> list[UpkeepSensor[Status] | UpkeepSensor[Coordinator]]:
        device, pick = coordinator_parts(entry, server_id, coordinator_id)
        return [
            UpkeepSensor(
                coordinator,
                _coordinator_decisions(coordinator_id),
                device,
                lambda status: status if pick(status) else None,
            ),
            UpkeepSensor(coordinator, COORDINATOR_AGENTS, device, pick),
        ]

    async_add_each(
        entry, coordinator, async_add_entities, lambda status: status.machines, machine
    )
    async_add_each(
        entry,
        coordinator,
        async_add_entities,
        lambda status: status.coordinators,
        one_coordinator,
    )


class UpkeepSensor[T](UpkeepEntity[T], SensorEntity):
    """A count or a time from the status."""

    entity_description: UpkeepSensorDescription[T]

    @property
    @override
    def available(self) -> bool:
        """A count Upkeep can't give is unavailable, where no backup is unknown."""
        return super().available and (
            self.entity_description.state_class is None or self.native_value is not None
        )

    @property
    @override
    def extra_state_attributes(self) -> dict[str, Any] | None:
        """Return what the sensor says beside its count."""
        describe = self.entity_description.attributes
        subject = self.subject
        if describe is None or subject is None:
            return None
        return describe(subject)

    @property
    @override
    def native_value(self) -> int | datetime | None:
        """Return the value now."""
        subject = self.subject
        return None if subject is None else self.entity_description.value(subject)
