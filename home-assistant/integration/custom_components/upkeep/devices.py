"""The devices: the server, each machine that works for it, and its coordinators.

A machine is a device of its own, reached through the server, since it has its
own version. A coordinator is a child device, a part of the same service.
"""

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_URL
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import device_registry as dr
from upkeepconnector import Status

from .const import DOMAIN

SYSTEMS = {"darwin": "macOS", "linux": "Linux", "win32": "Windows"}


def server_identifier(entry: ConfigEntry) -> tuple[str, str]:
    """Return the identifier of the server's device."""
    return (DOMAIN, str(entry.unique_id))


def machine_identifier(entry: ConfigEntry, machine_id: str) -> tuple[str, str]:
    """Return the identifier of a machine's device."""
    return (DOMAIN, f"{entry.unique_id}_machine_{machine_id}")


def coordinator_identifier(entry: ConfigEntry, coordinator_id: str) -> tuple[str, str]:
    """Return the identifier of a coordinator's device."""
    return (DOMAIN, f"{entry.unique_id}_coordinator_{coordinator_id}")


@callback
def async_update_server(hass: HomeAssistant, entry: ConfigEntry, version: str) -> str:
    """Add or update the server's device, and return its id."""
    return (
        dr.async_get(hass)
        .async_get_or_create(
            config_entry_id=entry.entry_id,
            identifiers={server_identifier(entry)},
            name=entry.title,
            manufacturer="Upkeep",
            entry_type=dr.DeviceEntryType.SERVICE,
            configuration_url=entry.data[CONF_URL],
            sw_version=version,
        )
        .id
    )


@callback
def async_update_devices(
    hass: HomeAssistant, entry: ConfigEntry, status: Status
) -> None:
    """Make the devices match a status: add, update and remove what changed."""
    registry = dr.async_get(hass)
    server = async_update_server(hass, entry, status.version)
    current = {server_identifier(entry)}
    for machine in status.machines:
        identifier = machine_identifier(entry, machine.id)
        current.add(identifier)
        system = SYSTEMS.get(machine.os or "", machine.os)
        registry.async_get_or_create(
            config_entry_id=entry.entry_id,
            identifiers={identifier},
            translation_key="machine",
            translation_placeholders={"name": machine.name},
            manufacturer="Upkeep",
            model=" ".join(filter(None, (system, machine.arch))) or None,
            entry_type=dr.DeviceEntryType.SERVICE,
            sw_version=machine.version,
            via_device_id=server,
        )
    for coordinator in status.coordinators:
        identifier = coordinator_identifier(entry, coordinator.id)
        current.add(identifier)
        registry.async_get_or_create_child(
            config_entry_id=entry.entry_id,
            identifiers={identifier},
            translation_key="coordinator",
            translation_placeholders={"name": coordinator.name},
            parent_device_id=server,
        )

    for device in (
        *dr.async_child_entries_for_config_entry(registry, entry.entry_id),
        *dr.async_entries_for_config_entry(registry, entry.entry_id),
    ):
        if any(
            identifier[0] == DOMAIN and identifier not in current
            for identifier in device.identifiers
        ):
            registry.async_remove_device(device.id)
