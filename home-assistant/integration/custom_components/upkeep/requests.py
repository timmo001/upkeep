"""The requests sent to Upkeep that still wait for a reply.

One stream brings every message, and each reply goes to the request it
answers. A request outlives the turn that asked it: a slow send carries on
past the turn's deadline, and a speaker's late reply is announced on it. Those
are stored by id, without their words, so a restart picks them up again.
"""

import asyncio
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from functools import partial
from typing import TypedDict

from homeassistant.components import persistent_notification
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_TOKEN, STATE_UNAVAILABLE, STATE_UNKNOWN
from homeassistant.core import Event, EventStateChangedData, HomeAssistant, callback
from homeassistant.helpers.event import async_track_state_change_event
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util
from upkeepconnector import (
    Message,
    UpkeepAuthError,
    UpkeepClient,
    UpkeepConnectionError,
    UpkeepError,
    UpkeepServerError,
    UpkeepUnavailableError,
    UpkeepUnreachableError,
)

from .const import (
    DOMAIN,
    FULL_ANSWER_MESSAGE,
    HANDOFF_GRACE,
    HANDOFF_LIMIT,
    LOGGER,
    LOST_MESSAGE,
    NOT_DELIVERED_MESSAGE,
)
from .link import async_follow, async_start_reauth
from .speech import full_answer, to_speech

STORAGE_VERSION = 1
SAVE_DELAY = 1

# How long to wait before sending again what Upkeep said it didn't take
RESEND_DELAY = 2

# How long the stream has to show a request whose own answer was lost
FIND_TIMEOUT = 30

# The same after a server error, as Upkeep streams what it kept before it answers
FAILED_FIND_TIMEOUT = 2

# How long a speaker that failed part way has to show it's unavailable
DROPPED_DELAY = 1

# How long setup waits for the stream to open
OPEN_TIMEOUT = 20


class StoredRequest(TypedDict):
    """A speaker's request as it's stored."""

    id: str
    at: str
    satellite: str


@dataclass(eq=False, slots=True)
class PendingRequest:
    """A request that waits for its reply."""

    sent: datetime
    satellite: str | None
    conversation: str | None = None
    text: str | None = field(default=None, repr=False)
    """What was said. A request picked up after a restart doesn't have it."""
    id: str | None = None
    """Upkeep's id for it, once it's known to have been kept."""
    at: datetime | None = None
    """When Upkeep kept it, by its own clock."""
    kept: asyncio.Event = field(default_factory=asyncio.Event)
    arrived: asyncio.Queue[Message | UpkeepError] = field(default_factory=asyncio.Queue)

    async def async_reply(self, *, interim: bool) -> Message:
        """Wait for the reply, or an interim one if that will do.

        Raises the error that kept the request from being sent.
        """
        while True:
            reply = await self.arrived.get()
            if isinstance(reply, UpkeepError):
                raise reply
            if interim or not reply.interim:
                return reply


class UpkeepRequests:
    """Sends an entry's requests, and gives each one its replies."""

    def __init__(
        self, hass: HomeAssistant, entry: ConfigEntry, client: UpkeepClient
    ) -> None:
        """Start with none waiting."""
        self._hass = hass
        self._entry = entry
        self._client = client
        self._token: str = entry.data[CONF_TOKEN]
        self._store = _store(hass, entry)
        self._pending: list[PendingRequest] = []
        # Replies that beat the answer saying which request they're for
        self._unclaimed: deque[Message] = deque(maxlen=20)
        self._last_id: str | None = None
        self._opened: asyncio.Future[None] = hass.loop.create_future()
        self._stopped = False
        self._listeners: list[Callable[[], None]] = []
        self.connected = False

    @property
    def waiting(self) -> int:
        """How many requests still wait for a reply."""
        return len(self._pending)

    @callback
    def async_add_listener(self, listener: Callable[[], None]) -> Callable[[], None]:
        """Call a listener each time the stream opens again or drops."""
        self._listeners.append(listener)
        return partial(self._listeners.remove, listener)

    async def async_start(self) -> None:
        """Open the stream, and pick up what was waiting before a restart."""
        now = dt_util.utcnow()
        stored = await self._store.async_load() or []
        for each in stored:
            at = datetime.fromisoformat(each["at"])
            if now - at < HANDOFF_LIMIT:
                pending = PendingRequest(at, each["satellite"], id=each["id"], at=at)
                self._pending.append(pending)
                self.async_announce_later(pending)
        self._last_id = min(
            (each.id for each in self._pending if each.id), default=None
        )

        self._entry.async_create_background_task(
            self._hass,
            async_follow(
                self._hass,
                self._entry,
                lambda opened: self._client.messages(self._last_id, opened),
                opened=self._async_opened,
                received=self._async_received,
                dropped=self._async_dropped,
            ),
            f"{DOMAIN} messages",
        )
        try:
            async with asyncio.timeout(OPEN_TIMEOUT):
                await self._opened
        except TimeoutError as err:
            raise UpkeepConnectionError("Upkeep's stream didn't open") from err

    async def async_stop(self) -> None:
        """Store what's still waiting. The entry cancels the tasks."""
        self._stopped = True
        await self._store.async_save(self._to_store())

    @callback
    def async_send(
        self, text: str, *, conversation: str, satellite: str | None, area: str | None
    ) -> PendingRequest:
        """Send words without waiting, and return the request to follow.

        Finish it with `async_finish` or `async_announce_later`.
        """
        pending = PendingRequest(dt_util.utcnow(), satellite, conversation, text)
        self._pending.append(pending)
        self._entry.async_create_background_task(
            self._hass,
            self._async_deliver(pending, text, conversation, area),
            f"{DOMAIN} request",
        )
        return pending

    @callback
    def async_finish(self, pending: PendingRequest) -> None:
        """Stop waiting for a request's reply. One still being sent carries on."""
        self._pending.remove(pending)
        self._async_save()

    @callback
    def async_announce_later(self, pending: PendingRequest) -> None:
        """Announce a speaker's reply on it when it comes."""
        if self._stopped:
            # It's stored, so the entry announces it once it's loaded again
            return
        self._entry.async_create_background_task(
            self._hass, self._async_announce_reply(pending), f"{DOMAIN} late reply"
        )

    def speech(self, question: str | None, reply: Message) -> str:
        """Return a reply to speak, putting it in a notification when that loses some."""
        speech, has_more = to_speech(reply.text)
        speech = reply.spoken or speech
        if has_more:
            written = full_answer(reply.text)
            persistent_notification.async_create(
                self._hass,
                f"> {question}\n\n{written}" if question else written,
                self._entry.title,
            )
            speech = f"{speech}\n{FULL_ANSWER_MESSAGE}".strip()
        return speech

    async def _async_deliver(
        self, pending: PendingRequest, text: str, conversation: str, area: str | None
    ) -> None:
        """Send a request, however long that takes, and find out its id."""
        send = partial(
            self._client.send,
            text,
            conversation=conversation,
            satellite=pending.satellite,
            area=area,
        )
        try:
            try:
                message = await send()
            except UpkeepUnavailableError:
                # The one refusal that's safe to send again
                await asyncio.sleep(RESEND_DELAY)
                message = await send()
        except UpkeepUnreachableError as err:
            pending.arrived.put_nowait(err)
        except (UpkeepConnectionError, UpkeepServerError) as err:
            # Upkeep may have kept it, and then the stream shows it
            answered = isinstance(err, UpkeepServerError)
            try:
                async with asyncio.timeout(
                    FAILED_FIND_TIMEOUT if answered else FIND_TIMEOUT
                ):
                    await pending.kept.wait()
            except TimeoutError:
                pending.arrived.put_nowait(err)
        except UpkeepError as err:
            if isinstance(err, UpkeepAuthError):
                async_start_reauth(self._hass, self._entry, self._token)
            pending.arrived.put_nowait(err)
        else:
            self._async_kept(pending, message)

    async def _async_announce_reply(self, pending: PendingRequest) -> None:
        """Wait for a late reply and announce it, or say it won't come."""
        waited = dt_util.utcnow() - pending.sent
        deadline = (
            self._hass.loop.time()
            + (HANDOFF_LIMIT + HANDOFF_GRACE - waited).total_seconds()
        )
        message: str | None = None
        try:
            async with asyncio.timeout_at(deadline):
                reply = await pending.async_reply(interim=False)
        except TimeoutError:
            LOGGER.debug("Leaving the reply to %s for Upkeep to announce", pending.id)
        except UpkeepConnectionError as err:
            LOGGER.debug("A speaker's request didn't reach Upkeep: %s", err)
            message = LOST_MESSAGE
        except UpkeepError as err:
            LOGGER.debug("Upkeep didn't take a speaker's request: %s", err)
            message = NOT_DELIVERED_MESSAGE
        else:
            # Upkeep announces a reply later than this itself. Its own times
            # decide, so a reply is never announced by both, or by neither.
            if pending.at is not None and reply.at - pending.at <= HANDOFF_LIMIT:
                message = self.speech(pending.text, reply)

        if message is not None and pending.satellite is not None:
            await self._async_announce(pending.satellite, message, deadline)
        # Only now, so a restart before it was announced picks it up again
        self.async_finish(pending)

    async def _async_announce(
        self, satellite: str, message: str, deadline: float
    ) -> None:
        """Announce on a speaker, waiting until the deadline for one that isn't there.

        Home Assistant skips an unavailable speaker without an error.
        """
        while True:
            try:
                async with asyncio.timeout_at(deadline):
                    await self._async_wait_for_speaker(satellite)
            except TimeoutError:
                LOGGER.warning(
                    "Gave up announcing a reply, as %s wasn't available", satellite
                )
                return
            try:
                await self._hass.services.async_call(
                    "assist_satellite",
                    "announce",
                    {"message": message},
                    target={"entity_id": satellite},
                    blocking=True,
                )
            except Exception as err:
                # One that dropped out part way is unavailable a moment later
                await asyncio.sleep(DROPPED_DELAY)
                if not self._speaker_available(satellite):
                    continue
                LOGGER.warning("Couldn't announce a reply: %r", err)
            return

    async def _async_wait_for_speaker(self, satellite: str) -> None:
        """Wait until a speaker is there to announce on."""
        changed = asyncio.Event()

        @callback
        def tell(_: Event[EventStateChangedData]) -> None:
            changed.set()

        stop = async_track_state_change_event(self._hass, satellite, tell)
        try:
            while not self._speaker_available(satellite):
                changed.clear()
                await changed.wait()
        finally:
            stop()

    def _speaker_available(self, satellite: str) -> bool:
        state = self._hass.states.get(satellite)
        return state is not None and state.state not in (
            STATE_UNAVAILABLE,
            STATE_UNKNOWN,
        )

    @callback
    def _async_kept(self, pending: PendingRequest, message: Message) -> None:
        """Note which message a request became, and give it replies that came first."""
        if pending.id is not None:
            return
        pending.id = message.id
        pending.at = message.at
        pending.kept.set()
        if self._last_id is None:
            # Nothing's been seen yet, so a dropped stream starts from here
            self._last_id = message.id
        for reply in [each for each in self._unclaimed if each.reply_to == message.id]:
            self._unclaimed.remove(reply)
            pending.arrived.put_nowait(reply)
        self._async_save()

    @callback
    def _async_opened(self) -> None:
        self.connected = True
        if not self._opened.done():
            self._opened.set_result(None)
        self._async_tell()

    @callback
    def _async_dropped(self, err: UpkeepError) -> None:
        was_connected, self.connected = self.connected, False
        if not self._opened.done():
            self._opened.set_exception(err)
        if was_connected:
            self._async_tell()

    @callback
    def _async_tell(self) -> None:
        for listener in tuple(self._listeners):
            listener()

    @callback
    def _async_received(self, message: Message) -> None:
        """Give a message to the request it is, or the one it answers."""
        self._last_id = message.id
        if message.from_person:
            for pending in self._pending:
                if (
                    pending.id is None
                    and pending.conversation == message.conversation
                    and pending.text == message.text
                ):
                    self._async_kept(pending, message)
                    return
        elif message.reply_to is not None:
            for pending in self._pending:
                if pending.id == message.reply_to:
                    pending.arrived.put_nowait(message)
                    return
            if any(pending.id is None for pending in self._pending):
                self._unclaimed.append(message)

    @callback
    def _async_save(self) -> None:
        if self._stopped:
            return
        self._store.async_delay_save(self._to_store, SAVE_DELAY)

    @callback
    def _to_store(self) -> list[StoredRequest]:
        """Return the speakers' requests whose replies would be announced."""
        return [
            StoredRequest(id=each.id, at=each.at.isoformat(), satellite=each.satellite)
            for each in self._pending
            if each.id and each.at and each.satellite
        ]


def _store(hass: HomeAssistant, entry: ConfigEntry) -> Store[list[StoredRequest]]:
    return Store(
        hass, STORAGE_VERSION, f"{DOMAIN}.{entry.entry_id}.requests", private=True
    )


async def async_remove_stored(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Forget what a removed entry was waiting for."""
    await _store(hass, entry).async_remove()
