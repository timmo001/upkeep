"""What the status entities share: their device, and when they're available."""

from collections.abc import Callable, Iterable
from typing import override

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import callback
from homeassistant.helpers.device_registry import ChildDeviceInfo, DeviceInfo
from homeassistant.helpers.entity import Entity, EntityDescription
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity
from upkeepconnector import Coordinator, Machine, Status

from .coordinator import UpkeepCoordinator
from .devices import coordinator_identifier, machine_identifier, server_identifier

# Entities are looked up by the thing in the status they're about
type Pick[T] = Callable[[Status], T | None]

# A device's own identifier, and its info. The identifier is beside it as Home
# Assistant 2026.12 changed how it's read back from the info
type Device = tuple[str, DeviceInfo | ChildDeviceInfo]


class UpkeepEntity[T](CoordinatorEntity[UpkeepCoordinator]):
    """An entity about the server, a machine or a coordinator."""

    _attr_has_entity_name = True

    def __init__(
        self,
        coordinator: UpkeepCoordinator,
        description: EntityDescription,
        device: Device,
        pick: Pick[T],
    ) -> None:
        """Describe an entity on a device."""
        super().__init__(coordinator)
        self.entity_description = description
        self._pick = pick
        identifier, self._attr_device_info = device
        self._attr_unique_id = f"{identifier}_{description.key}"

    @property
    def subject(self) -> T | None:
        """What the entity is about, or nothing once Upkeep no longer has it."""
        return self._pick(self.coordinator.data)

    @property
    @override
    def available(self) -> bool:
        """Whether Upkeep is there to say, and still has it."""
        return self.coordinator.connected and self.subject is not None


def server_device(entry: ConfigEntry) -> Device:
    """Return the server's device."""
    identifier = server_identifier(entry)
    return identifier[1], DeviceInfo(identifiers={identifier})


def whole(status: Status) -> Status:
    """Pick the whole status, for an entity about the server."""
    return status


def machine_parts(entry: ConfigEntry, machine_id: str) -> tuple[Device, Pick[Machine]]:
    """Return a machine's device, and how to find it in a status."""
    identifier = machine_identifier(entry, machine_id)
    return (
        (identifier[1], DeviceInfo(identifiers={identifier})),
        lambda status: next(
            (each for each in status.machines if each.id == machine_id), None
        ),
    )


def coordinator_parts(
    entry: ConfigEntry, server_device_id: str, coordinator_id: str
) -> tuple[Device, Pick[Coordinator]]:
    """Return a coordinator's device, and how to find it in a status."""
    identifier = coordinator_identifier(entry, coordinator_id)
    return (
        (
            identifier[1],
            ChildDeviceInfo(
                identifiers={identifier}, parent_device_id=server_device_id
            ),
        ),
        lambda status: next(
            (each for each in status.coordinators if each.id == coordinator_id), None
        ),
    )


@callback
def async_add_each(
    entry: ConfigEntry,
    coordinator: UpkeepCoordinator,
    async_add_entities: AddConfigEntryEntitiesCallback,
    listed: Callable[[Status], Iterable[Machine | Coordinator]],
    build: Callable[[str], Iterable[Entity]],
) -> None:
    """Add entities for each thing in a list now, and for new ones as they come."""
    known: set[str] = set()

    @callback
    def check() -> None:
        current = {each.id for each in listed(coordinator.data)}
        new = current - known
        # Forgetting one that's gone adds it again if it comes back
        known.clear()
        known.update(current)
        if new:
            async_add_entities(entity for each in sorted(new) for entity in build(each))

    check()
    entry.async_on_unload(coordinator.async_add_listener(check))
