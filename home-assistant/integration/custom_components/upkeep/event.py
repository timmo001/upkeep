"""An event for each new decision in Upkeep."""

from typing import override

from homeassistant.components.event import EventEntity, EventEntityDescription
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from upkeepconnector import Status

from . import UpkeepConfigEntry
from .coordinator import UpkeepCoordinator
from .entity import UpkeepEntity, server_device, whole

# Everything comes over one stream
PARALLEL_UPDATES = 0

OTHER = "other"

NEW_DECISION = EventEntityDescription(
    key="new_decision",
    translation_key="new_decision",
    event_types=[
        "asks_you",
        "decision",
        "failure",
        "landing",
        "output",
        "permission",
        "review",
        "unowned_session",
        "wiki_change",
        OTHER,
    ],
)


async def async_setup_entry(
    hass: HomeAssistant,
    entry: UpkeepConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the event."""
    if (coordinator := entry.runtime_data.status) is not None:
        async_add_entities([UpkeepNewDecision(coordinator, entry)])


class UpkeepNewDecision(UpkeepEntity[Status], EventEntity):
    """Fires for each decision that wasn't in the status before.

    What's open when Home Assistant starts isn't new. What's added while the
    connection is down is, as the next status shows it.
    """

    def __init__(
        self, coordinator: UpkeepCoordinator, entry: UpkeepConfigEntry
    ) -> None:
        """Take what's open now as seen."""
        super().__init__(coordinator, NEW_DECISION, server_device(entry), whole)
        self._seen = {each.id for each in coordinator.data.open}

    @callback
    @override
    def _handle_coordinator_update(self) -> None:
        """Fire once for each new decision."""
        # First, so coming back from unavailable isn't part of the event itself
        super()._handle_coordinator_update()
        items = self.coordinator.data.open
        for item in items:
            if item.id in self._seen:
                continue
            kind = item.kind.replace("-", "_")
            self._trigger_event(
                kind if kind in self.event_types else OTHER,
                {
                    "id": item.id,
                    "urgent": item.urgent,
                    "coordinator": item.coordinator,
                    "area": item.area,
                },
            )
            self.async_write_ha_state()
        self._seen = {each.id for each in items}
