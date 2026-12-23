"""The client for an Upkeep server's plain HTTP routes.

It never calls Upkeep's RPC and never sends `x-upkeep-version`, so a server of
any version lets it in. Ask for a feature to find out whether a server has it:
one that doesn't raises `UpkeepNotFoundError`. Versions can't be compared.
"""

import codecs
from collections.abc import AsyncGenerator, Callable, Mapping, Sequence
import json
import logging
from typing import Any, Final

from aiohttp import (
    ClientConnectorError,
    ClientError,
    ClientResponse,
    ClientSession,
    ClientTimeout,
    ConnectionTimeoutError,
)
from yarl import URL

from .events import EventReader
from .exceptions import (
    UpkeepAuthError,
    UpkeepBadRequestError,
    UpkeepConnectionError,
    UpkeepError,
    UpkeepForbiddenError,
    UpkeepNotFoundError,
    UpkeepPairingCodeError,
    UpkeepPairingKindError,
    UpkeepResponseError,
    UpkeepServerError,
    UpkeepUnavailableError,
    UpkeepUnreachableError,
)
from .models import Health, Message, Paired, Status

_LOGGER = logging.getLogger(__name__)

SCOPE: Final = "home-assistant"
"""The scope of a token made for Home Assistant."""

# Every route the client uses, named here only
HEALTH_PATH: Final = "/api/health"
PAIR_PATH: Final = "/api/pairing/complete"
REQUESTS_PATH: Final = "/api/requests"
REQUEST_EVENTS_PATH: Final = "/api/requests/events"
STATUS_PATH: Final = "/api/home/status"
STATUS_EVENTS_PATH: Final = "/api/home/events"
OWN_TOKEN_PATH: Final = "/api/tokens/self"  # noqa: S105 - a route

MESSAGE_EVENT: Final = "message"
STATUS_EVENT: Final = "status"

TIMEOUT: Final = 15
"""How long an ordinary request may take, in seconds."""

SEND_TIMEOUT: Final = 60
"""How long sending words may take. Upkeep may first have to wake who answers."""

STREAM_READ_TIMEOUT: Final = 60
"""How long a stream may be silent. Upkeep sends a keep-alive every 25 seconds."""


def parse_address(address: str) -> str:
    """Return an address as the client uses it, over HTTPS when it has no scheme.

    A path stays, as Upkeep can be served under one. Raises `ValueError` for
    anything that isn't an HTTP address.
    """
    typed = address.strip()
    url = URL(typed if "://" in typed else f"https://{typed}")
    if (
        url.scheme not in ("http", "https")
        or not url.host
        or any(character.isspace() for character in typed)
        # A lone word is more likely a mistake than a server's name
        or not ("." in typed or ":" in typed)
    ):
        raise ValueError("Not an HTTP address")
    if url.user or url.password:
        raise ValueError("An address can't hold a name or password")
    return str(url.with_query(None).with_fragment(None)).rstrip("/")


class UpkeepClient:
    """Talks to one Upkeep server."""

    def __init__(
        self, session: ClientSession, url: str, token: str | None = None
    ) -> None:
        """Talk to the server at `url`, with a token once there is one."""
        self._session = session
        self._url = url.rstrip("/")
        self._headers = {"Authorization": f"Bearer {token}"} if token else {}

    @property
    def url(self) -> str:
        """The server's address."""
        return self._url

    async def health(self) -> Health:
        """Read the server's id and version. Sends no token."""
        return Health.from_dict(await self._json("GET", HEALTH_PATH, signed=False))

    async def pair(
        self, code: str, name: str, scopes: Sequence[str] = (SCOPE,)
    ) -> Paired:
        """Trade a one-time pairing code for a token.

        A server that knows `scopes` refuses a code of another kind before it
        makes a token. An older one makes it anyway, so check the answer's
        scope.
        """
        return Paired.from_dict(
            await self._json(
                "POST",
                PAIR_PATH,
                body={"code": code, "name": name, "scopes": list(scopes)},
                signed=False,
            )
        )

    async def revoke(self) -> None:
        """Revoke the client's own token. One that's already gone is fine."""
        try:
            (await self._open("DELETE", OWN_TOKEN_PATH)).release()
        except UpkeepForbiddenError:
            raise
        except UpkeepAuthError as error:
            _LOGGER.debug("The token was already gone: %s", error)

    async def send(
        self,
        text: str,
        *,
        conversation: str,
        satellite: str | None = None,
        area: str | None = None,
    ) -> Message:
        """Send words and return them as Upkeep kept them.

        `UpkeepUnavailableError` means Upkeep didn't keep them, so they can be
        sent again. After an `UpkeepServerError`, or another
        `UpkeepConnectionError` than `UpkeepUnreachableError`, it may have, so
        don't: look for the message by its `conversation` in `messages` instead.
        Any other error means it didn't.
        """
        body = {"text": text, "conversation": conversation}
        if satellite is not None:
            body["satellite"] = satellite
        if area is not None:
            body["area"] = area
        return Message.from_dict(
            await self._json("POST", REQUESTS_PATH, body=body, timeout=SEND_TIMEOUT)
        )

    async def messages(
        self,
        after: str | None = None,
        opened: Callable[[], None] | None = None,
    ) -> AsyncGenerator[Message]:
        """Yield each message as it's kept, until the server ends the stream.

        Starts from now, or replays everything after the message id `after`.
        `opened` is called once the stream is open. One that can't be read is
        skipped.
        """
        params = {"after": after} if after else None
        async for data in self._stream(
            REQUEST_EVENTS_PATH, MESSAGE_EVENT, params, opened
        ):
            try:
                message = Message.from_dict(data)
            except UpkeepResponseError as error:
                _LOGGER.debug("Skipped: %s", error)
                continue
            yield message

    async def status(self) -> Status:
        """Read what's waiting and what's running."""
        return Status.from_dict(await self._json("GET", STATUS_PATH))

    async def statuses(
        self, opened: Callable[[], None] | None = None
    ) -> AsyncGenerator[Status]:
        """Yield the whole status now and on each change, until the server ends the stream.

        `opened` is called once the stream is open. One that can't be read is
        skipped.
        """
        async for data in self._stream(STATUS_EVENTS_PATH, STATUS_EVENT, None, opened):
            try:
                status = Status.from_dict(data)
            except UpkeepResponseError as error:
                _LOGGER.debug("Skipped: %s", error)
                continue
            yield status

    async def _stream(
        self,
        path: str,
        event_type: str,
        params: Mapping[str, str] | None,
        opened: Callable[[], None] | None,
    ) -> AsyncGenerator[Any]:
        """Yield the JSON of each event of one type."""
        response = await self._open(
            "GET",
            path,
            params=params,
            timeout=ClientTimeout(
                total=None, sock_connect=TIMEOUT, sock_read=STREAM_READ_TIMEOUT
            ),
        )
        try:
            if response.content_type != "text/event-stream":
                raise UpkeepResponseError(
                    f"GET {path} answered with {response.content_type}, not a stream"
                )
            if opened is not None:
                opened()
            reader = EventReader()
            # A character can be split across chunks
            decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
            async for chunk in response.content.iter_any():
                for event in reader.feed(decoder.decode(chunk)):
                    if event.type != event_type:
                        continue
                    try:
                        data = json.loads(event.data)
                    except ValueError:
                        _LOGGER.debug("Skipped an event that isn't JSON")
                        continue
                    yield data
        except (ClientError, TimeoutError) as error:
            raise UpkeepConnectionError("Upkeep's stream dropped") from error
        finally:
            response.close()

    async def _json(
        self,
        method: str,
        path: str,
        *,
        body: Mapping[str, Any] | None = None,
        timeout: float = TIMEOUT,
        signed: bool = True,
    ) -> Any:
        """Send a request and return its JSON."""
        response = await self._open(
            method,
            path,
            body=body,
            timeout=ClientTimeout(total=timeout),
            signed=signed,
        )
        async with response:
            try:
                return await response.json(content_type=None)
            except (ClientError, TimeoutError) as error:
                raise UpkeepConnectionError(
                    f"Upkeep's answer to {method} {path} was cut off"
                ) from error
            except ValueError as error:
                raise UpkeepResponseError(
                    f"Upkeep didn't answer {method} {path} with JSON"
                ) from error

    async def _open(
        self,
        method: str,
        path: str,
        *,
        params: Mapping[str, str] | None = None,
        body: Mapping[str, Any] | None = None,
        timeout: ClientTimeout | None = None,
        signed: bool = True,
    ) -> ClientResponse:
        """Send a request and return its response unread, once it says it worked."""
        try:
            response = await self._session.request(
                method,
                f"{self._url}{path}",
                params=params,
                json=body,
                headers=self._headers if signed else None,
                timeout=timeout or ClientTimeout(total=TIMEOUT),
                # A redirect could take the token or the words to another address
                allow_redirects=False,
            )
        except (ClientConnectorError, ConnectionTimeoutError) as error:
            raise UpkeepUnreachableError(
                f"Couldn't connect for {method} {path} ({type(error).__name__})"
            ) from error
        except (ClientError, TimeoutError) as error:
            raise UpkeepConnectionError(
                f"No answer to {method} {path} ({type(error).__name__})"
            ) from error
        if 200 <= response.status < 300:
            return response
        async with response:
            raise await _refusal(response, method, path)


async def _refusal(response: ClientResponse, method: str, path: str) -> UpkeepError:
    """Return the error that matches the server's answer."""
    try:
        body = await response.json(content_type=None)
    except ClientError, TimeoutError, ValueError:
        body = None
    said = None
    if isinstance(body, dict):
        # Pairing says `error` and the other routes `message`
        said = body.get("message") or body.get("error")
    message = f"{method} {path} answered {response.status}"
    if isinstance(said, str):
        message = f"{message}: {said}"
    errors: dict[int, type[UpkeepError]] = {
        400: UpkeepBadRequestError,
        401: UpkeepAuthError,
        403: UpkeepForbiddenError,
        404: UpkeepNotFoundError,
        503: UpkeepUnavailableError,
    }
    if path == PAIR_PATH:
        errors |= {409: UpkeepPairingKindError, 410: UpkeepPairingCodeError}
    other = UpkeepServerError if response.status >= 500 else UpkeepResponseError
    return errors.get(response.status, other)(message)
