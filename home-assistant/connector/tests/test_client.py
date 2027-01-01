"""The client against a server that speaks Upkeep's routes over real HTTP."""

from collections.abc import Awaitable, Callable
import json
from typing import Any

from aiohttp import web
from aiohttp.test_utils import TestClient
import pytest

from upkeepconnector import (
    Project,
    UpkeepAuthError,
    UpkeepBadRequestError,
    UpkeepClient,
    UpkeepConnectionError,
    UpkeepForbiddenError,
    UpkeepNotFoundError,
    UpkeepPairingCodeError,
    UpkeepPairingKindError,
    UpkeepResponseError,
    UpkeepServerError,
    UpkeepUnavailableError,
    UpkeepUnreachableError,
    client as client_module,
    parse_address,
)

type Handler = Callable[[web.Request], Awaitable[web.StreamResponse]]
type Connect = Callable[..., Awaitable[UpkeepClient]]

MESSAGE = {
    "id": "req_2",
    "thread": "tok_1",
    "from": "general",
    "text": "Café is open",
    "at": "2026-12-01T10:00:00.000Z",
    "replyTo": "req_1",
    "conversation": "c1",
    "something": "new",
}
STATUS: dict[str, Any] = {
    "version": "1.2.3",
    "open": [
        {
            "id": "h1",
            "kind": "brand-new",
            "urgent": True,
            "coordinator": "general",
            "area": "work",
            "extra": 1,
        }
    ],
    "working": {"agents": 3, "runs": 1},
    "machines": [{"id": "m1", "connected": True, "working": {"agents": 3, "runs": 1}}],
    "coordinators": [
        {"id": "general", "name": "General", "working": True, "agents": 2}
    ],
    "backup": "2026-12-01T03:00:00.000Z",
}


@pytest.fixture(name="connect")
def connect_fixture(aiohttp_client: Any) -> Connect:
    """Serve one route and return a client for it."""

    async def connect(
        method: str, path: str, handler: Handler, token: str | None = "secret"
    ) -> UpkeepClient:
        app = web.Application()
        app.router.add_route(method, path, handler)
        server: TestClient[web.Request, web.Application] = await aiohttp_client(app)
        return UpkeepClient(server.session, str(server.make_url("/")), token)

    return connect


def answers(status: int, body: Any = None, **kwargs: Any) -> Handler:
    """Answer every request the same way."""

    async def handler(_: web.Request) -> web.StreamResponse:
        return web.json_response(body, status=status, **kwargs)

    return handler


def streams(*chunks: bytes, drop: bool = False) -> Handler:
    """Answer with a stream, sent in these chunks."""

    async def handler(request: web.Request) -> web.StreamResponse:
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        for chunk in chunks:
            await response.write(chunk)
        if drop:
            assert request.transport
            request.transport.abort()
        return response

    return handler


def event(event_type: str, data: Any) -> bytes:
    """Write an event as Upkeep does."""
    text = json.dumps(data, ensure_ascii=False)
    return f"event: {event_type}\ndata: {text}\n\n".encode()


@pytest.mark.parametrize(
    ("typed", "address"),
    [
        (" upkeep.example.com ", "https://upkeep.example.com"),
        ("http://upkeep.example.com/", "http://upkeep.example.com"),
        ("http://upkeep", "http://upkeep"),
        ("upkeep:8080", "https://upkeep:8080"),
        ("https://example.com/upkeep/?a=1#b", "https://example.com/upkeep"),
    ],
)
def test_address(typed: str, address: str) -> None:
    """An address keeps its path, and is HTTPS unless it says otherwise."""
    assert parse_address(typed) == address


@pytest.mark.parametrize(
    "typed",
    [
        "",
        "ftp://example.com",
        "https://",
        "https://me:pass@example.com",
        "not an address",
        "upkeep",
    ],
)
def test_not_an_address(typed: str) -> None:
    """Anything else is refused."""
    with pytest.raises(ValueError, match="address"):
        parse_address(typed)


async def test_health_sends_no_token(connect: Connect) -> None:
    """The address may not be the user's own server yet, so it gets no token."""
    seen: list[str | None] = []

    async def handler(request: web.Request) -> web.Response:
        seen.append(request.headers.get("Authorization"))
        return web.json_response({"version": "1.2.3", "protocol": 1, "id": "srv"})

    client = await connect("GET", "/api/health", handler)
    health = await client.health()
    assert (health.id, health.version) == ("srv", "1.2.3")
    assert seen == [None]


async def test_health_without_an_id(connect: Connect) -> None:
    """An older server has no id."""
    client = await connect("GET", "/api/health", answers(200, {"version": "1"}))
    assert (await client.health()).id is None


async def test_pair(connect: Connect) -> None:
    """Pairing asks for a Home Assistant token and keeps it out of the repr."""
    bodies: list[Any] = []

    async def handler(request: web.Request) -> web.Response:
        bodies.append(await request.json())
        return web.json_response(
            {"secret": "s3cret", "token": {"id": "t", "scope": "home-assistant"}}
        )

    client = await connect("POST", "/api/pairing/complete", handler, None)
    paired = await client.pair("ABCD", "Home")
    assert (paired.secret, paired.scope) == ("s3cret", "home-assistant")
    assert "s3cret" not in repr(paired)
    assert bodies == [{"code": "ABCD", "name": "Home", "scopes": ["home-assistant"]}]


@pytest.mark.parametrize(
    ("status", "error"),
    [
        (400, UpkeepBadRequestError),
        (409, UpkeepPairingKindError),
        (410, UpkeepPairingCodeError),
        (500, UpkeepResponseError),
    ],
)
async def test_pairing_refused(
    connect: Connect, status: int, error: type[Exception]
) -> None:
    """Each refusal is its own error, with what Upkeep said."""
    client = await connect(
        "POST", "/api/pairing/complete", answers(status, {"error": "No, sorry"})
    )
    with pytest.raises(error, match="No, sorry"):
        await client.pair("ABCD", "Home")


@pytest.mark.parametrize(
    ("status", "error"),
    [
        (302, UpkeepResponseError),
        (401, UpkeepAuthError),
        (403, UpkeepForbiddenError),
        (404, UpkeepNotFoundError),
        (502, UpkeepServerError),
        (503, UpkeepUnavailableError),
    ],
)
async def test_request_refused(
    connect: Connect, status: int, error: type[Exception]
) -> None:
    """The other routes say why under `message`."""
    client = await connect(
        "GET", "/api/home/status", answers(status, {"message": "No"})
    )
    with pytest.raises(error, match="No"):
        await client.status()


async def test_refused_without_json(connect: Connect) -> None:
    """A proxy's own error page is still an error."""

    async def handler(_: web.Request) -> web.Response:
        return web.Response(status=502, text="<html>")

    client = await connect("GET", "/api/home/status", handler)
    with pytest.raises(UpkeepResponseError, match="502"):
        await client.status()


async def test_revoke(connect: Connect) -> None:
    """A token revokes itself, and one that's gone is no error."""
    path = "/api/tokens/self"

    async def gone(_: web.Request) -> web.Response:
        return web.Response(status=204)

    await (await connect("DELETE", path, gone)).revoke()
    await (await connect("DELETE", path, answers(401))).revoke()
    with pytest.raises(UpkeepForbiddenError):
        await (await connect("DELETE", path, answers(403))).revoke()


async def test_send(connect: Connect) -> None:
    """Words go with where they were spoken, when they were."""
    bodies: list[Any] = []

    async def handler(request: web.Request) -> web.Response:
        bodies.append(await request.json())
        return web.json_response(MESSAGE)

    client = await connect("POST", "/api/requests", handler)
    message = await client.send(
        "Hi", conversation="c1", satellite="assist_satellite.den", area="Den"
    )
    await client.send("Hi", conversation="c1")
    assert (message.id, message.reply_to) == ("req_2", "req_1")
    assert not message.from_person
    assert "Café" not in repr(message)
    assert bodies == [
        {
            "text": "Hi",
            "conversation": "c1",
            "satellite": "assist_satellite.den",
            "area": "Den",
        },
        {"text": "Hi", "conversation": "c1"},
    ]


async def test_messages(connect: Connect) -> None:
    """Messages are read however they're split up, and unreadable ones skipped."""
    whole = event("message", MESSAGE)
    split = whole.index("é".encode()) + 1
    queries: list[dict[str, str]] = []
    stream = streams(
        b": open\n\n",
        whole[:split],
        whole[split:],
        event("message", {"id": "req_3"}),
        event("message", {**MESSAGE, "at": "2026-12-01T10:00:00"}),
        event("message", {**MESSAGE, "text": 1}),
        b"data: not json\n\n",
        event("something-new", MESSAGE),
        event("message", {**MESSAGE, "id": "req_4", "interim": True}).replace(
            b"\n", b"\r\n"
        ),
        b": keep-alive\n\n",
    )

    async def handler(request: web.Request) -> web.StreamResponse:
        queries.append(dict(request.query))
        return await stream(request)

    client = await connect("GET", "/api/requests/events", handler)
    opened: list[bool] = []
    messages = [
        each async for each in client.messages("req_1", lambda: opened.append(True))
    ]
    assert [(each.id, each.interim) for each in messages] == [
        ("req_2", False),
        ("req_4", True),
    ]
    assert messages[0].text == "Café is open"
    assert opened == [True]
    assert queries == [{"after": "req_1"}]


async def test_dropped_stream(connect: Connect) -> None:
    """A stream that's cut off says so, after what it did send."""
    client = await connect(
        "GET",
        "/api/requests/events",
        streams(event("message", MESSAGE), drop=True),
    )
    seen = []
    with pytest.raises(UpkeepConnectionError):  # noqa: PT012 - it fails part way
        async for each in client.messages():
            seen.append(each.id)  # noqa: PERF401
    assert seen == ["req_2"]


async def test_not_a_stream(connect: Connect) -> None:
    """A login page in the stream's place is refused before it counts as open."""

    async def login(_: web.Request) -> web.Response:
        return web.Response(text="<html>", content_type="text/html")

    client = await connect("GET", "/api/requests/events", login)
    opened: list[bool] = []
    with pytest.raises(UpkeepResponseError, match="text/html"):
        await anext(client.messages(opened=lambda: opened.append(True)))
    assert not opened


async def test_status(connect: Connect) -> None:
    """The document is read whole, with defaults for what's left out."""
    client = await connect("GET", "/api/home/status", answers(200, STATUS))
    status = await client.status()
    assert (status.version, status.agents, status.runs) == ("1.2.3", 3, 1)
    assert status.open[0].kind == "brand-new"
    assert status.machines[0].name == "m1"
    assert status.coordinators[0].agents == 2
    assert status.backup is not None
    # A server that names no project is one from before it did
    assert status.project is None


@pytest.mark.parametrize(
    ("sent", "colour"),
    [
        ({"name": "kettle", "colour": [0, 255, 190]}, (0, 255, 190)),
        ({"name": "kettle"}, None),
    ],
)
async def test_status_project(
    connect: Connect, sent: dict[str, Any], colour: tuple[int, int, int] | None
) -> None:
    """The shown decision's project has a name, and a colour when it has one."""
    client = await connect(
        "GET", "/api/home/status", answers(200, STATUS | {"project": sent})
    )
    assert (await client.status()).project == Project(name="kettle", colour=colour)


async def test_statuses(connect: Connect) -> None:
    """Each document is yielded, and one that can't be read is skipped."""
    without_backup = {key: value for key, value in STATUS.items() if key != "backup"}
    client = await connect(
        "GET",
        "/api/home/events",
        streams(
            event("status", STATUS),
            event("status", {"open": []}),
            event("status", without_backup),
        ),
    )
    statuses = [each async for each in client.statuses()]
    assert [each.backup is not None for each in statuses] == [True, False]
    # A server that says nothing of the Inbox is unknown, not nothing waiting
    assert [each.inbox_questions for each in statuses] == [None, None]


async def test_unreadable_answers(connect: Connect) -> None:
    """An answer that isn't what it should be is an error of the client's own."""

    async def not_json(_: web.Request) -> web.Response:
        return web.Response(text="<html>")

    client = await connect("GET", "/api/home/status", not_json)
    with pytest.raises(UpkeepResponseError, match="JSON"):
        await client.status()
    client = await connect("GET", "/api/home/status", answers(200, []))
    with pytest.raises(UpkeepResponseError, match="can't be read"):
        await client.status()


async def test_unreachable(aiohttp_client: Any, unused_tcp_port: int) -> None:
    """Nothing was sent when there's nothing to connect to."""
    server: TestClient[web.Request, web.Application] = await aiohttp_client(
        web.Application()
    )
    client = UpkeepClient(server.session, f"http://127.0.0.1:{unused_tcp_port}")
    with pytest.raises(UpkeepUnreachableError):
        await client.send("Hi", conversation="c1")


async def test_no_answer(connect: Connect, monkeypatch: pytest.MonkeyPatch) -> None:
    """No server, or one that stops part way, is a connection error."""

    async def cut_off(request: web.Request) -> web.StreamResponse:
        response = web.StreamResponse(headers={"Content-Length": "100"})
        await response.prepare(request)
        await response.write(b"{")
        assert request.transport
        request.transport.abort()
        return response

    client = await connect("GET", "/api/health", cut_off)
    with pytest.raises(UpkeepConnectionError, match="cut off"):
        await client.health()

    async def refuse(*_: Any, **__: Any) -> None:
        raise TimeoutError

    monkeypatch.setattr(client._session, "request", refuse)
    with pytest.raises(UpkeepConnectionError, match="TimeoutError"):
        await client.health()
    assert client_module.SEND_TIMEOUT > 30
    assert client.url.startswith("http://")
