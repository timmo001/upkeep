"""Speaking to Upkeep: in time, late, and when something goes wrong on the way."""

import asyncio
from collections.abc import AsyncGenerator, Callable
from datetime import timedelta
from typing import Any
from unittest.mock import patch

from homeassistant.components import conversation
from homeassistant.config_entries import SOURCE_REAUTH
from homeassistant.const import CONF_TIMEOUT, STATE_UNAVAILABLE
from homeassistant.core import Context, HomeAssistant, ServiceCall
from homeassistant.helpers import (
    area_registry as ar,
    device_registry as dr,
    entity_registry as er,
)
import pytest
from pytest_homeassistant_custom_component.common import (
    MockConfigEntry,
    async_mock_service,
)

from custom_components.upkeep.const import (
    HANDOFF_LIMIT,
    HANDOFF_MESSAGE,
    LOST_MESSAGE,
    NOT_DELIVERED_MESSAGE,
)
from custom_components.upkeep.link import async_follow

from .fake_upkeep import FakeUpkeep

AGENT = "conversation.upkeep"
KITCHEN = "assist_satellite.kitchen"
OFFICE = "assist_satellite.office"


@pytest.fixture(autouse=True)
def announced(hass: HomeAssistant) -> list[ServiceCall]:
    """Return the announcements made, on speakers that are there."""
    hass.states.async_set(KITCHEN, "idle")
    hass.states.async_set(OFFICE, "idle")
    return async_mock_service(hass, "assist_satellite", "announce")


@pytest.fixture
def impatient(hass: HomeAssistant, loaded: MockConfigEntry) -> MockConfigEntry:
    """Return the entry with a wait that's over almost at once."""
    object.__setattr__(loaded, "options", {CONF_TIMEOUT: 0.05})
    return loaded


def ask(
    hass: HomeAssistant,
    text: str,
    satellite: str | None = KITCHEN,
    conversation_id: str | None = None,
) -> asyncio.Task[conversation.ConversationResult]:
    """Say something to Upkeep, on a speaker unless it's typed."""
    return hass.async_create_task(
        conversation.async_converse(
            hass,
            text,
            conversation_id,
            Context(),
            agent_id=AGENT,
            satellite_id=satellite,
        )
    )


def speech(result: conversation.ConversationResult) -> Any:
    """Return what's spoken."""
    return result.response.speech["plain"]["speech"]


def said(calls: list[ServiceCall]) -> list[tuple[str, str]]:
    """Return where each announcement was made, and its words."""
    return [(call.data["entity_id"], call.data["message"]) for call in calls]


async def test_reply_in_time(
    hass: HomeAssistant, loaded: MockConfigEntry, upkeep: FakeUpkeep
) -> None:
    """A reply is spoken as plain text, and a question keeps listening."""
    device = dr.async_get(hass).async_get_or_create(
        config_entry_id=loaded.entry_id, identifiers={("test", "kitchen")}
    )
    area = ar.async_get(hass).async_create("Kitchen")
    dr.async_get(hass).async_update_device(device.id, area_id=area.id)
    # Or its state would take the entity's id
    hass.states.async_remove(KITCHEN)
    er.async_get(hass).async_get_or_create(
        "assist_satellite",
        "test",
        "1",
        suggested_object_id="kitchen",
        device_id=device.id,
    )

    turn = ask(hass, "What's on today?")
    request = await upkeep.wait_for_request("What's on today?")
    upkeep.reply(request, "Just **one** thing. Want to hear it?")
    result = await turn
    assert speech(result) == "Just one thing. Want to hear it?"
    assert result.continue_conversation
    assert (request["satellite"], request["area"]) == (KITCHEN, "Kitchen")
    assert request["conversation"] == result.conversation_id

    turn = ask(hass, "Yes", conversation_id=result.conversation_id)
    request = await upkeep.wait_for_request("Yes")
    assert request["conversation"] == result.conversation_id
    upkeep.reply(request, "Lunch.")
    assert speech(await turn) == "Lunch."


async def test_typed(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
) -> None:
    """A typed turn waits longer than a speaker, for the answer itself, then says so."""
    turn = ask(hass, "Hello", None)
    request = await upkeep.wait_for_request("Hello")
    assert "satellite" not in request
    upkeep.reply(request, "Looking.", interim=True)
    await asyncio.sleep(impatient.options[CONF_TIMEOUT] * 2)
    upkeep.reply(request, "Hi **you**.")
    assert speech(await turn) == "Hi **you**."
    with patch("custom_components.upkeep.conversation.TYPED_TIMEOUT", 0.05):
        assert "will be in Upkeep" in speech(await ask(hass, "Hello again", None))
        upkeep.answer_requests.clear()
        with patch.object(upkeep.message_stream, "send"):
            assert "don't know whether" in speech(await ask(hass, "Got this?", None))
    assert not announced


async def test_interim_then_answer(
    hass: HomeAssistant,
    loaded: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
) -> None:
    """A note that it's being looked at ends the turn, and the answer is announced."""
    turn = ask(hass, "Any news?")
    request = await upkeep.wait_for_request("Any news?")
    upkeep.reply(request, "Let me check.", interim=True)
    assert speech(await turn) == "Let me check."
    upkeep.reply(request, "Nothing new.")
    await upkeep.until(lambda: announced)
    assert said(announced) == [(KITCHEN, "Nothing new.")]


async def test_two_speakers_late(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
) -> None:
    """Late replies, out of order, are each announced where they were asked."""
    results = await asyncio.gather(
        ask(hass, "Kitchen?", KITCHEN), ask(hass, "Office?", OFFICE)
    )
    assert [speech(each) for each in results] == [HANDOFF_MESSAGE] * 2
    office = await upkeep.wait_for_request("Office?")
    upkeep.reply(office, "One sec.", interim=True)
    upkeep.reply(office, "For office.", after=HANDOFF_LIMIT)
    upkeep.reply(await upkeep.wait_for_request("Kitchen?"), "For kitchen.")
    await upkeep.until(lambda: len(announced) == 2)
    assert said(announced) == [(OFFICE, "For office."), (KITCHEN, "For kitchen.")]


async def test_two_speakers_in_time(
    hass: HomeAssistant, loaded: MockConfigEntry, upkeep: FakeUpkeep
) -> None:
    """Replies in time don't cross either."""
    kitchen, office = ask(hass, "Kitchen?", KITCHEN), ask(hass, "Office?", OFFICE)
    upkeep.reply(await upkeep.wait_for_request("Office?"), "For office.")
    upkeep.reply(await upkeep.wait_for_request("Kitchen?"), "For kitchen.")
    assert speech(await kitchen) == "For kitchen."
    assert speech(await office) == "For office."


async def test_reply_left_to_upkeep(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
) -> None:
    """A reply past the limit is Upkeep's own to announce."""
    await ask(hass, "Slow one")
    requests = impatient.runtime_data.requests
    upkeep.reply(
        await upkeep.wait_for_request("Slow one"),
        "Done.",
        after=HANDOFF_LIMIT + timedelta(seconds=1),
    )
    await upkeep.until(lambda: not requests._pending)
    assert not announced


async def test_no_reply(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
) -> None:
    """The wait for a reply that never comes ends."""
    requests = impatient.runtime_data.requests
    with patch("custom_components.upkeep.requests.HANDOFF_GRACE", -HANDOFF_LIMIT):
        await ask(hass, "Anyone?")
        await upkeep.until(lambda: not requests._pending)
    assert not announced


async def test_slow_send(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
) -> None:
    """A send that outlasts the turn is finished, and its reply still announced."""
    upkeep.answer_requests.clear()
    with patch.object(upkeep.message_stream, "send"):
        # Not on the stream either, so only the answer says what it became
        assert speech(await ask(hass, "Take your time")) == HANDOFF_MESSAGE
    request = await upkeep.wait_for_request("Take your time")
    upkeep.reply(request, "Got there.")
    await asyncio.sleep(0.05)
    assert not announced
    upkeep.answer_requests.set()
    await upkeep.until(lambda: announced)
    assert said(announced) == [(KITCHEN, "Got there.")]


async def test_lost_answer(
    hass: HomeAssistant, loaded: MockConfigEntry, upkeep: FakeUpkeep
) -> None:
    """A request whose own answer was lost is found on the stream, and not sent twice."""
    upkeep.lose_answers = True
    turn = ask(hass, "Did you get that?")
    upkeep.reply(await upkeep.wait_for_request("Did you get that?"), "I did.")
    assert speech(await turn) == "I did."
    assert len(upkeep.requests) == 1


async def test_lost_for_good(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
) -> None:
    """A speaker that said it would answer says so when it can't."""
    upkeep.lose_answers = True
    with (
        patch("custom_components.upkeep.requests.FIND_TIMEOUT", 0.1),
        patch.object(upkeep.message_stream, "send"),
    ):
        assert speech(await ask(hass, "Hello")) == HANDOFF_MESSAGE
        await upkeep.until(lambda: announced)
    assert said(announced) == [(KITCHEN, LOST_MESSAGE)]


async def test_refused_outright(
    hass: HomeAssistant, loaded: MockConfigEntry, upkeep: FakeUpkeep
) -> None:
    """A refusal is said at once, and a server error once the stream shows nothing."""
    # Long enough to fail the test if a sure refusal waited
    with patch("custom_components.upkeep.requests.FAILED_FIND_TIMEOUT", 60):
        for status in (302, 400):
            upkeep.refuse_requests = [status]
            assert "can't take that" in speech(await ask(hass, "Hello"))
    with patch("custom_components.upkeep.requests.FAILED_FIND_TIMEOUT", 0.05):
        upkeep.refuse_requests = [502]
        assert "can't take that" in speech(await ask(hass, "Hello"))


async def test_refused_once(
    hass: HomeAssistant, loaded: MockConfigEntry, upkeep: FakeUpkeep
) -> None:
    """A 503 means it wasn't kept, so it's sent once more."""
    upkeep.refuse_requests = [503]
    with patch("custom_components.upkeep.requests.RESEND_DELAY", 0):
        turn = ask(hass, "Try again")
        upkeep.reply(await upkeep.wait_for_request("Try again"), "Here now.")
        assert speech(await turn) == "Here now."


async def test_refused_twice(
    hass: HomeAssistant,
    loaded: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
) -> None:
    """A second 503 is said, in the turn or after it."""
    upkeep.refuse_requests = [503, 503]
    with patch("custom_components.upkeep.requests.RESEND_DELAY", 0):
        assert "can't take that right now" in speech(await ask(hass, "Hello"))

    upkeep.refuse_requests = [503, 503]
    object.__setattr__(loaded, "options", {CONF_TIMEOUT: 0.05})
    with patch("custom_components.upkeep.requests.RESEND_DELAY", 0.1):
        assert speech(await ask(hass, "Hello")) == HANDOFF_MESSAGE
        await upkeep.until(lambda: announced)
    assert said(announced) == [(KITCHEN, NOT_DELIVERED_MESSAGE)]


async def test_unreachable(
    hass: HomeAssistant,
    loaded: MockConfigEntry,
    upkeep: FakeUpkeep,
    unused_tcp_port: int,
) -> None:
    """A server that isn't there is said at once."""
    client = loaded.runtime_data.requests._client
    with patch.object(client, "_url", f"http://127.0.0.1:{unused_tcp_port}"):
        assert "can't reach Upkeep" in speech(await ask(hass, "Hello"))


async def test_refused_token(
    hass: HomeAssistant,
    loaded: MockConfigEntry,
    upkeep: FakeUpkeep,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A token Upkeep no longer takes is said aloud, and asks the user to pair again."""
    upkeep.tokens.clear()
    assert "sign in again" in speech(await ask(hass, "Hello"))
    (flow,) = hass.config_entries.flow.async_progress()
    assert flow["context"]["source"] == SOURCE_REAUTH
    assert "first-token" not in caplog.text


async def test_token_removed_while_idle(
    hass: HomeAssistant, loaded: MockConfigEntry, upkeep: FakeUpkeep
) -> None:
    """The stream ending isn't proof the token is gone, but the next 401 is."""
    upkeep.drop()
    await upkeep.until(lambda: len(upkeep.caught_up_from) == 2)
    assert not hass.config_entries.flow.async_progress()
    upkeep.tokens.clear()
    upkeep.drop()
    await upkeep.until(hass.config_entries.flow.async_progress)


async def test_stream_that_never_lasts(
    hass: HomeAssistant, loaded: MockConfigEntry, upkeep: FakeUpkeep
) -> None:
    """One that opens and ends at once is tried less and less, until one lasts."""
    slept: list[float] = []
    lasts = asyncio.Event()
    real_sleep = asyncio.sleep

    async def sleep(delay: float) -> None:
        slept.append(delay)
        if len(slept) == 5:
            lasts.set()
            await asyncio.Event().wait()
        await real_sleep(0)

    async def ends_at_once(
        opened: Callable[[], None],
    ) -> AsyncGenerator[None]:
        opened()
        if len(slept) == 3:
            await real_sleep(0.1)
        return
        yield

    with (
        patch("custom_components.upkeep.link.RECONNECT_MAX", 0.05),
        patch("custom_components.upkeep.link.asyncio.sleep", sleep),
    ):
        task = hass.async_create_background_task(
            async_follow(
                hass,
                loaded,
                ends_at_once,
                opened=lambda: None,
                received=lambda _: None,
                dropped=lambda _: None,
            ),
            "stream",
        )
        await lasts.wait()
        task.cancel()
    assert slept == [0.01, 0.02, 0.04, 0.01, 0.02]


async def test_dropped_stream(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
) -> None:
    """A reply sent while the stream was down is caught up on."""
    await ask(hass, "Still there?")
    request = await upkeep.wait_for_request("Still there?")
    upkeep.fail["/api/requests/events"] = 502
    upkeep.drop()
    await upkeep.until(lambda: not upkeep.message_stream.queues)
    upkeep.reply(request, "Yes.")
    upkeep.fail.clear()
    await upkeep.until(lambda: announced)
    assert said(announced) == [(KITCHEN, "Yes.")]
    assert upkeep.caught_up_from == [None, request["id"]]


async def test_restart(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
    hass_storage: dict[str, Any],
) -> None:
    """A reply that came while Home Assistant was off is announced when it's back."""
    await ask(hass, "My private words")
    request = await upkeep.wait_for_request("My private words")
    await hass.config_entries.async_unload(impatient.entry_id)
    stored = hass_storage[f"upkeep.{impatient.entry_id}.requests"]["data"]
    assert [each["id"] for each in stored] == [request["id"]]
    assert "private" not in str(stored)

    upkeep.reply(request, "| a table |\n\nWelcome back.")
    assert await hass.config_entries.async_setup(impatient.entry_id)
    await upkeep.until(lambda: announced)
    assert said(announced)[0][1].startswith("Welcome back.")
    assert upkeep.caught_up_from[-1] == request["id"]
    await hass.config_entries.async_unload(impatient.entry_id)
    assert hass_storage[f"upkeep.{impatient.entry_id}.requests"]["data"] == []


async def test_speaker_away(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A reply waits for its speaker, through a restart too, but not for ever."""
    hass.states.async_set(KITCHEN, STATE_UNAVAILABLE)
    await ask(hass, "Are you there?")
    upkeep.reply(await upkeep.wait_for_request("Are you there?"), "Here.")
    await asyncio.sleep(0.05)
    await hass.config_entries.async_reload(impatient.entry_id)
    hass.states.async_remove(KITCHEN)
    await asyncio.sleep(0.05)
    assert not announced
    hass.states.async_set(KITCHEN, "idle")
    await upkeep.until(lambda: announced)
    assert said(announced) == [(KITCHEN, "Here.")]
    await upkeep.until(lambda: not impatient.runtime_data.requests.waiting)

    hass.states.async_set(KITCHEN, STATE_UNAVAILABLE)
    with patch(
        "custom_components.upkeep.requests.HANDOFF_GRACE",
        timedelta(seconds=0.3) - HANDOFF_LIMIT,
    ):
        await ask(hass, "Still away?")
        upkeep.reply(await upkeep.wait_for_request("Still away?"), "Secret plans.")
        await upkeep.until(lambda: "Gave up announcing" in caplog.text)
    assert len(announced) == 1
    assert "Secret plans" not in caplog.text


async def test_speaker_drops_out(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
) -> None:
    """A speaker that drops out part way hears it once it's back."""
    tried: list[str] = []

    async def drop_out(call: ServiceCall) -> None:
        tried.append(call.data["message"])
        if len(tried) == 1:
            hass.states.async_set(KITCHEN, STATE_UNAVAILABLE)
            raise ConnectionError

    hass.services.async_register("assist_satellite", "announce", drop_out)
    with patch("custom_components.upkeep.requests.DROPPED_DELAY", 0):
        await ask(hass, "Hello")
        upkeep.reply(await upkeep.wait_for_request("Hello"), "Hi.")
        await upkeep.until(lambda: tried)
        await asyncio.sleep(0.05)
        assert impatient.runtime_data.requests.waiting == 1
        hass.states.async_set(KITCHEN, "idle")
        await upkeep.until(lambda: not impatient.runtime_data.requests.waiting)
    assert tried == ["Hi.", "Hi."]


async def test_restart_too_late(
    hass: HomeAssistant,
    entry: MockConfigEntry,
    upkeep: FakeUpkeep,
    hass_storage: dict[str, Any],
) -> None:
    """A request older than the limit isn't picked up."""
    hass_storage[f"upkeep.{entry.entry_id}.requests"] = {
        "version": 1,
        "minor_version": 1,
        "key": f"upkeep.{entry.entry_id}.requests",
        "data": [
            {"id": "req_1", "at": "2026-01-01T00:00:00+00:00", "satellite": KITCHEN}
        ],
    }
    assert await hass.config_entries.async_setup(entry.entry_id)
    assert upkeep.caught_up_from == [None]


async def test_reload_during_a_turn(
    hass: HomeAssistant,
    loaded: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
) -> None:
    """A turn cut off by a reload hands its reply to the entry that comes back."""
    object.__setattr__(loaded, "options", {CONF_TIMEOUT: 0.3})
    turn = ask(hass, "Hold on")
    request = await upkeep.wait_for_request("Hold on")
    await upkeep.until(lambda: loaded.runtime_data.requests._pending[0].id)
    await hass.config_entries.async_reload(loaded.entry_id)
    assert speech(await turn) == HANDOFF_MESSAGE
    upkeep.reply(request, "Holding.")
    await upkeep.until(lambda: announced)
    assert said(announced) == [(KITCHEN, "Holding.")]


async def test_remove_while_waiting(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    announced: list[ServiceCall],
    hass_storage: dict[str, Any],
) -> None:
    """Nothing is announced, stored or asked once the entry is removed."""
    await ask(hass, "Never mind")
    request = await upkeep.wait_for_request("Never mind")
    await hass.config_entries.async_remove(impatient.entry_id)
    upkeep.reply(request, "Too late.")
    upkeep.drop()
    await hass.async_block_till_done(wait_background_tasks=True)
    assert not announced
    assert not hass.config_entries.flow.async_progress()
    assert not [key for key in hass_storage if key.startswith("upkeep.")]


async def test_announcing_fails(
    hass: HomeAssistant,
    impatient: MockConfigEntry,
    upkeep: FakeUpkeep,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A speaker that's gone is logged, without the words."""
    hass.services.async_remove("assist_satellite", "announce")
    await ask(hass, "Hello")
    upkeep.reply(await upkeep.wait_for_request("Hello"), "Secret plans.")
    await upkeep.until(lambda: "Couldn't announce" in caplog.text)
    assert "Secret plans" not in caplog.text
