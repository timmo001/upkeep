"""Splits a server-sent event stream into its events."""

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class ServerEvent:
    """One event from a stream, with its data as text."""

    type: str
    data: str


class EventReader:
    """Reads events out of a stream, however its text is split up on the way."""

    def __init__(self) -> None:
        """Start with nothing read."""
        self._buffer = ""
        self._type = ""
        self._data: list[str] = []

    def feed(self, text: str) -> list[ServerEvent]:
        """Take the next text that arrived, and return the events it finished."""
        *lines, self._buffer = (self._buffer + text).split("\n")
        done: list[ServerEvent] = []
        for raw in lines:
            line = raw.removesuffix("\r")
            if line.startswith("event:"):
                self._type = line[6:].strip()
            elif line.startswith("data:"):
                self._data.append(line[5:].removeprefix(" "))
            elif not line:
                if self._data:
                    done.append(
                        ServerEvent(self._type or "message", "\n".join(self._data))
                    )
                self._type = ""
                self._data = []
        return done
