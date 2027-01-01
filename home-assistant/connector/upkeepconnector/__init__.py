"""Talks to an Upkeep server: pairing, requests and their replies, and its status."""

from .client import SCOPE, SEND_TIMEOUT, UpkeepClient, parse_address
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
from .models import (
    Coordinator,
    Health,
    Machine,
    Message,
    OpenItem,
    Paired,
    Project,
    Status,
)

__all__ = [
    "SCOPE",
    "SEND_TIMEOUT",
    "Coordinator",
    "Health",
    "Machine",
    "Message",
    "OpenItem",
    "Paired",
    "Project",
    "Status",
    "UpkeepAuthError",
    "UpkeepBadRequestError",
    "UpkeepClient",
    "UpkeepConnectionError",
    "UpkeepError",
    "UpkeepForbiddenError",
    "UpkeepNotFoundError",
    "UpkeepPairingCodeError",
    "UpkeepPairingKindError",
    "UpkeepResponseError",
    "UpkeepServerError",
    "UpkeepUnavailableError",
    "UpkeepUnreachableError",
    "parse_address",
]
