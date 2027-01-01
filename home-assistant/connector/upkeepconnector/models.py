"""What Upkeep sends, read from its JSON.

Upkeep only ever adds fields, so a field these don't know is ignored, and one
an older server doesn't send has a default. A value that can't be read raises
`UpkeepResponseError`.
"""

from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Self

from .exceptions import UpkeepResponseError


def _read[T](what: str, build: Callable[[], T]) -> T:
    """Build a value from JSON, as one error when the JSON doesn't fit."""
    try:
        return build()
    except (AttributeError, KeyError, TypeError, ValueError) as error:
        # Only the kind of value: what was in it may be the user's own words
        raise UpkeepResponseError(f"Upkeep sent {what} that can't be read") from error


def _text(value: Any) -> str:
    """Return the value when it's text."""
    if not isinstance(value, str):
        raise TypeError("Not text")
    return value


def _optional_text(value: Any) -> str | None:
    """Return the value when it's text, or nothing when it's left out."""
    return None if value is None else _text(value)


def _instant(value: Any) -> datetime:
    """Return a time that knows its zone."""
    at = datetime.fromisoformat(_text(value))
    if at.tzinfo is None:
        raise ValueError("No time zone")
    return at


@dataclass(frozen=True, slots=True)
class Health:
    """What any caller can read about a server."""

    version: str
    id: str | None
    """The server's lasting id. An older server has none."""

    @classmethod
    def from_dict(cls, data: Any) -> Self:
        """Read it as Upkeep sends it."""
        return _read(
            "its health",
            lambda: cls(
                version=_text(data["version"]), id=_optional_text(data.get("id"))
            ),
        )


@dataclass(frozen=True, slots=True)
class Paired:
    """The token a pairing code was traded for."""

    secret: str = field(repr=False)
    scope: str
    """What the token may do. The code decides it, not the caller."""

    @classmethod
    def from_dict(cls, data: Any) -> Self:
        """Read it as Upkeep sends it."""
        return _read(
            "a pairing answer",
            lambda: cls(
                secret=_text(data["secret"]), scope=_text(data["token"]["scope"])
            ),
        )


@dataclass(frozen=True, slots=True)
class Message:
    """A request, or a reply to one."""

    id: str
    """Ids sort by when the message was kept."""
    text: str = field(repr=False)
    at: datetime
    from_person: bool
    reply_to: str | None
    """The request a reply answers."""
    interim: bool
    """A reply that only says it's being looked at. The answer follows."""
    conversation: str | None
    spoken: str | None = field(default=None, repr=False)
    """A reply in plain words, to say instead of its text."""

    @classmethod
    def from_dict(cls, data: Any) -> Self:
        """Read it as Upkeep sends it."""
        return _read(
            "a message",
            lambda: cls(
                id=_text(data["id"]),
                text=_text(data["text"]),
                at=_instant(data["at"]),
                from_person=data.get("from") == "person",
                reply_to=_optional_text(data.get("replyTo")),
                interim=data.get("interim") is True,
                conversation=_optional_text(data.get("conversation")),
                spoken=_optional_text(data.get("spoken")),
            ),
        )


@dataclass(frozen=True, slots=True)
class OpenItem:
    """Something that waits on the user in Upkeep's Decisions."""

    id: str
    kind: str
    """A kind this client doesn't know is still an item."""
    urgent: bool
    coordinator: str | None
    """The id of the coordinator it belongs to."""
    area: str | None
    """`personal` or `work`."""

    @classmethod
    def from_dict(cls, data: Any) -> Self:
        """Read it as Upkeep sends it."""
        return cls(
            id=_text(data["id"]),
            kind=_text(data["kind"]),
            urgent=data.get("urgent") is True,
            coordinator=_optional_text(data.get("coordinator")),
            area=_optional_text(data.get("area")),
        )


@dataclass(frozen=True, slots=True)
class Project:
    """The project of the decision Upkeep shows first."""

    name: str
    colour: tuple[int, int, int] | None
    """Red, green and blue for a lamp, or None when it has no colour of its own."""

    @classmethod
    def from_dict(cls, data: Any) -> Self:
        """Read it as Upkeep sends it."""
        colour = data.get("colour")
        if colour is None:
            return cls(name=_text(data["name"]), colour=None)
        red, green, blue = (int(each) for each in colour)
        return cls(name=_text(data["name"]), colour=(red, green, blue))


@dataclass(frozen=True, slots=True)
class Machine:
    """A machine that runs work for Upkeep."""

    id: str
    name: str
    connected: bool
    agents: int
    """Agents working on it."""
    runs: int
    """Automation runs on a step there."""
    version: str | None
    os: str | None
    arch: str | None

    @classmethod
    def from_dict(cls, data: Any) -> Self:
        """Read it as Upkeep sends it."""
        machine_id = _text(data["id"])
        return cls(
            id=machine_id,
            name=_optional_text(data.get("name")) or machine_id,
            connected=data.get("connected") is True,
            agents=int(data["working"]["agents"]),
            runs=int(data["working"]["runs"]),
            version=_optional_text(data.get("version")),
            os=_optional_text(data.get("os")),
            arch=_optional_text(data.get("arch")),
        )


@dataclass(frozen=True, slots=True)
class Coordinator:
    """One of Upkeep's active coordinators."""

    id: str
    name: str
    working: bool
    """Whether its own session is working."""
    agents: int
    """How many of its agents are working, that session left out."""

    @classmethod
    def from_dict(cls, data: Any) -> Self:
        """Read it as Upkeep sends it."""
        coordinator_id = _text(data["id"])
        return cls(
            id=coordinator_id,
            name=_optional_text(data.get("name")) or coordinator_id,
            working=data.get("working") is True,
            agents=int(data.get("agents", 0)),
        )


@dataclass(frozen=True, slots=True)
class Status:
    """What's waiting and what's running, whole each time it's sent."""

    version: str
    """The server's version."""
    open: tuple[OpenItem, ...]
    machines: tuple[Machine, ...]
    coordinators: tuple[Coordinator, ...]
    agents: int
    """Every agent working, coordinators' own sessions included."""
    runs: int
    """Every automation run on a step."""
    backup: datetime | None
    """When the newest good backup was made."""
    inbox_questions: int | None
    """How many wait in the Plannotator Inbox, leaving out what `open` holds.

    None when Upkeep doesn't know, or is too old to say.
    """
    project: Project | None
    """None when nothing waits in `open`, or Upkeep is too old to say."""

    @classmethod
    def from_dict(cls, data: Any) -> Self:
        """Read it as Upkeep sends it."""
        return _read(
            "a status",
            lambda: cls(
                version=_text(data["version"]),
                open=tuple(OpenItem.from_dict(each) for each in data["open"]),
                machines=tuple(Machine.from_dict(each) for each in data["machines"]),
                coordinators=tuple(
                    Coordinator.from_dict(each) for each in data["coordinators"]
                ),
                agents=int(data["working"]["agents"]),
                runs=int(data["working"]["runs"]),
                backup=_instant(data["backup"]) if data.get("backup") else None,
                inbox_questions=None
                if data.get("inboxQuestions") is None
                else int(data["inboxQuestions"]),
                project=Project.from_dict(data["project"])
                if data.get("project")
                else None,
            ),
        )
