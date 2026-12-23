"""What the entities share: the devices they belong to."""

from homeassistant.config_entries import ConfigEntry

from .const import DOMAIN


def server_identifier(entry: ConfigEntry) -> tuple[str, str]:
    """Return the identifier of the server's own device."""
    return (DOMAIN, str(entry.unique_id))
