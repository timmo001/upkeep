"""The conversation agent that sends what's said to Upkeep."""

import asyncio
from typing import Literal, override

from homeassistant.components import conversation
from homeassistant.const import CONF_TIMEOUT, MATCH_ALL
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import (
    area_registry as ar,
    device_registry as dr,
    entity_registry as er,
)
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from upkeepconnector import UpkeepAuthError, UpkeepConnectionError, UpkeepError

from . import UpkeepConfigEntry
from .const import DEFAULT_TIMEOUT, DOMAIN, HANDOFF_MESSAGE, LOGGER
from .entity import server_device

# Replies come over one stream, so turns don't wait for each other
PARALLEL_UPDATES = 0

# How long a typed chat waits, as a late reply can't be announced there. Upkeep
# alone can take 20 seconds to say it has a request
TYPED_TIMEOUT = 120


async def async_setup_entry(
    hass: HomeAssistant,
    entry: UpkeepConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the agent."""
    async_add_entities([UpkeepConversationEntity(entry)])


class UpkeepConversationEntity(conversation.ConversationEntity):
    """Upkeep answering Assist.

    It has no CONTROL feature, so Home Assistant answers commands for its own
    devices before anything is sent.
    """

    _attr_has_entity_name = True
    _attr_name = None
    _attr_translation_key = "upkeep"

    def __init__(self, entry: UpkeepConfigEntry) -> None:
        """Answer for an entry's Upkeep."""
        self._entry = entry
        self._requests = entry.runtime_data.requests
        self._attr_unique_id = f"{entry.unique_id}_conversation"
        _, self._attr_device_info = server_device(entry)

    @override
    async def async_added_to_hass(self) -> None:
        """Follow whether Upkeep is there."""
        await super().async_added_to_hass()
        self.async_on_remove(
            self._requests.async_add_listener(self.async_write_ha_state)
        )

    @property
    @override
    def available(self) -> bool:
        """Whether Upkeep is there to answer."""
        return self._requests.connected

    @property
    @override
    def supported_languages(self) -> list[str] | Literal["*"]:
        """Return the languages it takes, which is any."""
        return MATCH_ALL

    @override
    async def _async_handle_message(
        self,
        user_input: conversation.ConversationInput,
        chat_log: conversation.ChatLog,
    ) -> conversation.ConversationResult:
        """Send what was said and answer with Upkeep's reply.

        A speaker isn't held up: at the timeout it says the reply will follow,
        and the reply is announced on it when it comes.
        """
        satellite = user_input.satellite_id
        timeout = (
            self._entry.options.get(CONF_TIMEOUT, DEFAULT_TIMEOUT)
            if satellite
            else TYPED_TIMEOUT
        )
        pending = self._requests.async_send(
            user_input.text,
            conversation=chat_log.conversation_id,
            satellite=satellite,
            area=_area_name(self.hass, satellite) if satellite else None,
        )
        handed_over = False
        try:
            async with asyncio.timeout(timeout):
                # Typed, nothing can be announced, so only the answer will do
                reply = await pending.async_reply(interim=satellite is not None)
        except TimeoutError as err:
            if satellite is None:
                raise HomeAssistantError(
                    translation_domain=DOMAIN,
                    translation_key="timeout" if pending.id else "timeout_unknown",
                ) from err
            handed_over = True
            answer = HANDOFF_MESSAGE
        except UpkeepError as err:
            LOGGER.debug("A request didn't reach Upkeep: %s", err)
            raise HomeAssistantError(
                translation_domain=DOMAIN, translation_key=_error_key(err)
            ) from err
        else:
            handed_over = reply.interim
            answer = (
                self._requests.speech(user_input.text, reply.text)
                if satellite
                else reply.text
            )
        finally:
            if handed_over:
                self._requests.async_announce_later(pending)
            else:
                self._requests.async_finish(pending)

        chat_log.async_add_assistant_content_without_tools(
            conversation.AssistantContent(agent_id=self.entity_id, content=answer)
        )
        return conversation.async_get_result_from_chat_log(user_input, chat_log)


def _error_key(err: UpkeepError) -> str:
    """Return the words for a request that wasn't sent."""
    if isinstance(err, UpkeepAuthError):
        return "invalid_auth"
    if isinstance(err, UpkeepConnectionError):
        return "cannot_connect"
    return "not_delivered"


@callback
def _area_name(hass: HomeAssistant, entity_id: str) -> str | None:
    """Return the name of the area an entity, or else its device, is in."""
    if (entity := er.async_get(hass).async_get(entity_id)) is None:
        return None
    area_id = entity.area_id
    if (
        area_id is None
        and entity.device_id
        and (device := dr.async_get(hass).async_get(entity.device_id))
    ):
        area_id = device.area_id
    if area_id and (area := ar.async_get(hass).async_get_area(area_id)):
        return area.name
    return None
