"""A stand-in for Upkeep that speaks the routes the integration uses, over real HTTP."""

import asyncio
from collections.abc import Callable, Generator
from contextlib import contextmanager
from copy import deepcopy
from datetime import UTC, datetime, timedelta
import json
from typing import Any

from aiohttp import web

SERVER_ID = "srv_stand_in"
CODE = "ABCDEFGH"
LIGHT_CODE = "LIGHTLIG"
WORKER_CODE = "WORKERWO"

STATUS: dict[str, Any] = {
    "version": "1.2.3",
    "open": [
        {
            "id": "held_1",
            "kind": "decision",
            "urgent": False,
            "coordinator": "general",
            "area": "personal",
        }
    ],
    "working": {"agents": 3, "runs": 1},
    "machines": [
        {
            "id": "workshop",
            "name": "Workshop",
            "version": "1.2.3",
            "os": "linux",
            "arch": "x64",
            "connected": True,
            "working": {"agents": 3, "runs": 1},
        }
    ],
    "coordinators": [
        {"id": "general", "name": "General", "working": True, "agents": 2}
    ],
    "backup": "2026-12-01T03:00:00.000Z",
    "inboxQuestions": 4,
}


class Stream:
    """The open streams of one route."""

    def __init__(self) -> None:
        """Start with none open."""
        self.queues: list[asyncio.Queue[str | None]] = []

    def send(self, event: str, data: dict[str, Any]) -> None:
        """Send an event down each of them."""
        for queue in self.queues:
            queue.put_nowait(f"event: {event}\ndata: {json.dumps(data)}\n\n")

    def drop(self) -> None:
        """End each of them, as the server does when it restarts."""
        for queue in self.queues:
            queue.put_nowait(None)

    async def serve(self, request: web.Request, first: list[str]) -> web.StreamResponse:
        """Answer with a stream that starts with these events."""
        queue: asyncio.Queue[str | None] = asyncio.Queue()
        for each in first:
            queue.put_nowait(each)
        self.queues.append(queue)
        response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
        await response.prepare(request)
        try:
            await response.write(b": open\n\n")
            while (text := await queue.get()) is not None:
                await response.write(text.encode())
        except ConnectionResetError:
            pass
        finally:
            self.queues.remove(queue)
        return response


class FakeUpkeep:
    """Pair, take requests, and stream the replies and statuses a test gives it."""

    def __init__(self) -> None:
        """Start with one token, and nothing asked."""
        self.url = ""
        self.id: str | None = SERVER_ID
        # The scope of each token it takes
        self.tokens = {"first-token": "home-assistant"}
        self.codes = {
            CODE: "home-assistant",
            LIGHT_CODE: "light",
            WORKER_CODE: "worker",
        }
        self.checks_scopes = True
        self.has_status = True
        self.status = deepcopy(STATUS)
        # Answer a route with this instead, such as {"/api/health": 500}
        self.fail: dict[str, int] = {}
        # What each POST of a request is refused with, in turn
        self.refuse_requests: list[int] = []
        # Held back until set, after the request is kept
        self.answer_requests = asyncio.Event()
        self.answer_requests.set()
        # Drop the connection instead of answering, once the request is kept
        self.lose_answers = False
        self.messages: list[dict[str, Any]] = []
        self.pairings: list[dict[str, Any]] = []
        self.caught_up_from: list[str | None] = []
        self.message_stream = Stream()
        self.status_stream = Stream()
        self.app = web.Application(middlewares=[self._refuse])
        router = self.app.router
        router.add_get("/api/health", self._health)
        router.add_post("/api/pairing/complete", self._pair)
        router.add_post("/api/requests", self._request)
        router.add_get("/api/requests/events", self._request_events)
        router.add_get("/api/home/status", self._status)
        router.add_get("/api/home/events", self._status_events)
        router.add_delete("/api/tokens/self", self._revoke)

    @property
    def requests(self) -> list[dict[str, Any]]:
        """The requests kept so far."""
        return [message for message in self.messages if message["from"] == "person"]

    async def until(self, met: Callable[[], object]) -> None:
        """Wait until something is so, failing the test if it never is."""
        async with asyncio.timeout(5):
            while not met():  # noqa: ASYNC110 - polls several things
                await asyncio.sleep(0.005)

    async def wait_for_request(self, text: str) -> dict[str, Any]:
        """Return a request once it's been kept."""
        await self.until(lambda: any(each["text"] == text for each in self.requests))
        return next(each for each in self.requests if each["text"] == text)

    def reply(
        self,
        request: dict[str, Any],
        text: str,
        *,
        interim: bool = False,
        after: timedelta = timedelta(seconds=1),
    ) -> None:
        """Reply to a request, some time after it by Upkeep's clock."""
        at = datetime.fromisoformat(request["at"]) + after
        extra = {"interim": True} if interim else {}
        self._keep(
            "general",
            text,
            at,
            replyTo=request["id"],
            conversation=request["conversation"],
            **extra,
        )

    def change(self, **fields: Any) -> None:
        """Change the status and send it whole, as Upkeep does."""
        self.status = {**self.status, **fields}
        self.status_stream.send("status", self.status)

    @contextmanager
    def broken(self, **fields: Any) -> Generator[None]:
        """Set fields for a while, then put them back."""
        before = {name: getattr(self, name) for name in fields}
        for name, value in fields.items():
            setattr(self, name, value)
        try:
            yield
        finally:
            for name, value in before.items():
                setattr(self, name, value)

    def drop(self) -> None:
        """End every open stream."""
        self.message_stream.drop()
        self.status_stream.drop()

    def _keep(
        self, sender: str, text: str, at: datetime, **fields: Any
    ) -> dict[str, Any]:
        message = {
            "id": f"req_{len(self.messages) + 1:04}",
            "thread": "tok_1",
            "from": sender,
            "text": text,
            "at": at.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            **fields,
        }
        self.messages.append(message)
        self.message_stream.send("message", message)
        return message

    @web.middleware
    async def _refuse(self, request: web.Request, handler: Any) -> web.StreamResponse:
        """Refuse a route the test failed, or a token this server doesn't take."""
        if status := self.fail.get(request.path):
            return web.json_response({"message": "Failed"}, status=status)
        if request.path not in ("/api/health", "/api/pairing/complete"):
            token = request.headers.get("Authorization", "").removeprefix("Bearer ")
            if not self.has_status and request.path.startswith("/api/home/"):
                raise web.HTTPNotFound
            if token not in self.tokens:
                return web.json_response({"message": "Unknown token"}, status=401)
            allowed = ["home-assistant"]
            if request.path == "/api/tokens/self":
                allowed.append("light")
            if self.tokens[token] not in allowed:
                return web.json_response({"message": "Wrong kind"}, status=403)
        response: web.StreamResponse = await handler(request)
        return response

    async def _health(self, _: web.Request) -> web.Response:
        body = {"version": self.status["version"], "protocol": 33}
        return web.json_response(body | ({"id": self.id} if self.id else {}))

    async def _pair(self, request: web.Request) -> web.Response:
        body = await request.json()
        self.pairings.append(body)
        if not body["code"]:
            return web.json_response({"error": "Invalid request body"}, status=400)
        scope = self.codes.get(body["code"])
        if scope is None:
            return web.json_response({"error": "Unknown code"}, status=410)
        if self.checks_scopes and scope not in body["scopes"]:
            return web.json_response({"error": "Another kind of code"}, status=409)
        secret = f"token-{len(self.pairings)}"
        self.tokens[secret] = scope
        return web.json_response(
            {
                "token": {"id": "tok_1", "name": body["name"], "scope": scope},
                "secret": secret,
            }
        )

    async def _revoke(self, request: web.Request) -> web.Response:
        del self.tokens[request.headers["Authorization"].removeprefix("Bearer ")]
        return web.Response(status=204)

    async def _request(self, request: web.Request) -> web.StreamResponse:
        if self.refuse_requests:
            return web.json_response(
                {"message": "Refused"}, status=self.refuse_requests.pop(0)
            )
        body = await request.json()
        message = self._keep("person", body.pop("text"), datetime.now(UTC), **body)
        if self.lose_answers:
            assert request.transport
            request.transport.abort()
        await self.answer_requests.wait()
        return web.json_response(message)

    async def _request_events(self, request: web.Request) -> web.StreamResponse:
        after = request.query.get("after")
        self.caught_up_from.append(after)
        missed = [each for each in self.messages if after and each["id"] > after]
        return await self.message_stream.serve(
            request,
            [f"event: message\ndata: {json.dumps(each)}\n\n" for each in missed],
        )

    async def _status(self, _: web.Request) -> web.Response:
        return web.json_response(self.status)

    async def _status_events(self, request: web.Request) -> web.StreamResponse:
        return await self.status_stream.serve(
            request, [f"event: status\ndata: {json.dumps(self.status)}\n\n"]
        )
