"""Names and limits the Upkeep integration uses in more than one place."""

import logging
from typing import Final

DOMAIN: Final = "upkeep"
LOGGER: Final = logging.getLogger(__package__)

TOKEN_NAME: Final = "Home Assistant"  # noqa: S105 - what Upkeep lists it as
EXAMPLE_URL: Final = "https://upkeep.example.com"

DEFAULT_TIMEOUT: Final = 20
MIN_TIMEOUT: Final = 5
MAX_TIMEOUT: Final = 120
