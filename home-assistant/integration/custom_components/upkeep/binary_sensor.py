"""Whether something needs you now, and what's connected and working."""

from collections.abc import Callable
from dataclasses import dataclass
from typing import override

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
    BinarySensorEntityDescription,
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
class UpkeepBinarySensorDescription[T](BinarySensorEntityDescription):
    """A binary sensor, and how to read it."""

    value: Callable[[T], bool]


NEEDS_YOU: UpkeepBinarySensorDescription[Status] = UpkeepBinarySensorDescription(
    key="needs_you",
    translation_key="needs_you",
    value=lambda status: any(
        each.urgent or each.kind == "permission" for each in status.open
    ),
)

SERVER_CONNECTED = BinarySensorEntityDescription(
    key="connected",
    translation_key="connected",
    device_class=BinarySensorDeviceClass.CONNECTIVITY,
    entity_category=EntityCategory.DIAGNOSTIC,
)

MACHINE_CONNECTED: UpkeepBinarySensorDescription[Machine] = (
    UpkeepBinarySensorDescription(
        key="connected",
        translation_key="connected",
        device_class=BinarySensorDeviceClass.CONNECTIVITY,
        entity_category=EntityCategory.DIAGNOSTIC,
        value=lambda machine: machine.connected,
    )
)

COORDINATOR_WORKING: UpkeepBinarySensorDescription[Coordinator] = (
    UpkeepBinarySensorDescription(
        key="working",
        translation_key="working",
        device_class=BinarySensorDeviceClass.RUNNING,
        value=lambda coordinator: coordinator.working or coordinator.agents > 0,
    )
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: UpkeepConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the binary sensors, and those of machines and coordinators as they come."""
    coordinator = entry.runtime_data.status
    if coordinator is None:
        return
    server_id = entry.runtime_data.device_id

    async_add_entities(
        [
            UpkeepBinarySensor(coordinator, NEEDS_YOU, server_device(entry), whole),
            UpkeepConnected(coordinator, SERVER_CONNECTED, server_device(entry), whole),
        ]
    )
    async_add_each(
        entry,
        coordinator,
        async_add_entities,
        lambda status: status.machines,
        lambda each: [
            UpkeepBinarySensor(
                coordinator, MACHINE_CONNECTED, *machine_parts(entry, each)
            )
        ],
    )
    async_add_each(
        entry,
        coordinator,
        async_add_entities,
        lambda status: status.coordinators,
        lambda each: [
            UpkeepBinarySensor(
                coordinator,
                COORDINATOR_WORKING,
                *coordinator_parts(entry, server_id, each),
            )
        ],
    )


class UpkeepBinarySensor[T](UpkeepEntity[T], BinarySensorEntity):
    """Something that's so or not in the status."""

    entity_description: UpkeepBinarySensorDescription[T]

    @property
    @override
    def is_on(self) -> bool | None:
        """Return whether it's so now."""
        subject = self.subject
        return None if subject is None else self.entity_description.value(subject)


class UpkeepConnected(UpkeepEntity[Status], BinarySensorEntity):
    """Whether Upkeep's status is coming in, which is known either way."""

    @property
    @override
    def available(self) -> bool:
        """Always, as this is what says the link is down."""
        return True

    @property
    @override
    def is_on(self) -> bool:
        """Return whether the stream is up."""
        return self.coordinator.connected
