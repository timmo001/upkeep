"""What can go wrong between a client and an Upkeep server."""


class UpkeepError(Exception):
    """Something went wrong talking to Upkeep. The others are kinds of it."""


class UpkeepConnectionError(UpkeepError):
    """Upkeep couldn't be reached, or the connection dropped or took too long."""


class UpkeepUnreachableError(UpkeepConnectionError):
    """No connection was made, so nothing was sent."""


class UpkeepResponseError(UpkeepError):
    """Upkeep answered with a status or a body the client doesn't expect."""


class UpkeepServerError(UpkeepResponseError):
    """Upkeep, or something in front of it, failed. It may have taken the request."""


class UpkeepAuthError(UpkeepError):
    """Upkeep refused the token. Only pairing again fixes it."""


class UpkeepForbiddenError(UpkeepAuthError):
    """Upkeep knows the token, but its kind may not do this."""


class UpkeepBadRequestError(UpkeepError):
    """Upkeep couldn't use what was sent, such as a blank pairing code."""


class UpkeepNotFoundError(UpkeepError):
    """Upkeep doesn't have the route here, so it doesn't have the feature yet."""


class UpkeepPairingCodeError(UpkeepError):
    """The pairing code is unknown, already used or too old."""


class UpkeepPairingKindError(UpkeepError):
    """The pairing code is for something else. No token was made."""


class UpkeepUnavailableError(UpkeepError):
    """Upkeep didn't take the request, so it's safe to send it again."""
