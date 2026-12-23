"""Names and limits the Upkeep integration uses in more than one place."""

from datetime import timedelta
import logging
from typing import Final

DOMAIN: Final = "upkeep"
LOGGER: Final = logging.getLogger(__package__)

TOKEN_NAME: Final = "Home Assistant"  # noqa: S105 - what Upkeep lists it as
EXAMPLE_URL: Final = "https://upkeep.example.com"

DEFAULT_TIMEOUT: Final = 20
MIN_TIMEOUT: Final = 5
MAX_TIMEOUT: Final = 120

HANDOFF_LIMIT: Final = timedelta(minutes=10)
"""How long after a request its reply is ours to announce. Upkeep announces later ones."""

HANDOFF_GRACE: Final = timedelta(minutes=1)
"""How much longer to listen, for a reply sent just inside the limit."""

HANDOFF_MESSAGE: Final = "On it, I'll tell you when it's done."
LOST_MESSAGE: Final = "Sorry, I lost touch with Upkeep before it took that."
NOT_DELIVERED_MESSAGE: Final = "Sorry, Upkeep couldn't take that. Try again later."
FULL_ANSWER_MESSAGE: Final = "I've put the full answer in your notifications."
