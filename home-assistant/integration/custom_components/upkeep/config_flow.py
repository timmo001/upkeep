"""Config flow for Upkeep: find a server, then pair with it using a one-time code.

The server's own id is the entry's unique id. That id is public, so anyone on
the network could announce another address for it: a saved address only changes
when the user types or confirms the new one, and the token is only ever sent
to an address they have.
"""

from collections.abc import Mapping
from typing import Any, override

from homeassistant.config_entries import (
    SOURCE_IGNORE,
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlowWithReload,
)
from homeassistant.const import CONF_CODE, CONF_TIMEOUT, CONF_TOKEN, CONF_URL
from homeassistant.core import callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.selector import (
    NumberSelector,
    NumberSelectorConfig,
    NumberSelectorMode,
    TextSelector,
)
from homeassistant.helpers.service_info.zeroconf import ZeroconfServiceInfo
import probatio
from upkeepconnector import (
    SCOPE,
    UpkeepBadRequestError,
    UpkeepClient,
    UpkeepError,
    UpkeepPairingCodeError,
    UpkeepPairingKindError,
    parse_address,
)
from yarl import URL

from .const import (
    DEFAULT_TIMEOUT,
    DOMAIN,
    EXAMPLE_URL,
    LOGGER,
    MAX_TIMEOUT,
    MIN_TIMEOUT,
    TOKEN_NAME,
)

STEP_USER_SCHEMA = probatio.Schema({probatio.Required(CONF_URL): TextSelector()})
STEP_PAIR_SCHEMA = probatio.Schema({probatio.Required(CONF_CODE): TextSelector()})
STEP_RECONFIGURE_SCHEMA = STEP_USER_SCHEMA.extend(STEP_PAIR_SCHEMA.schema)


class UpkeepConfigFlow(ConfigFlow, domain=DOMAIN):
    """Find an Upkeep server and pair with it."""

    VERSION = 1

    _url: str
    _server_id: str
    _known: ConfigEntry

    @staticmethod
    @callback
    @override
    def async_get_options_flow(config_entry: ConfigEntry) -> UpkeepOptionsFlow:
        """Return the options flow."""
        return UpkeepOptionsFlow()

    @override
    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Find a server by the address the user types."""
        errors: dict[str, str] = {}
        if user_input is not None:
            errors = await self._async_find(user_input[CONF_URL])
            if not errors:
                await self.async_set_unique_id(self._server_id)
                self._abort_if_unique_id_configured(updates={CONF_URL: self._url})
                return await self.async_step_pair()

        return self.async_show_form(
            step_id="user",
            data_schema=self.add_suggested_values_to_schema(
                STEP_USER_SCHEMA, user_input
            ),
            description_placeholders={"example_url": EXAMPLE_URL},
            errors=errors,
        )

    @override
    async def async_step_zeroconf(
        self, discovery_info: ZeroconfServiceInfo
    ) -> ConfigFlowResult:
        """Take a server that announced itself on the network, by what it says its address is."""
        server_id = discovery_info.properties.get("id")
        try:
            url = parse_address(discovery_info.properties.get("url") or "")
        except ValueError:
            return self.async_abort(reason="invalid_discovery")
        if not server_id or not url.startswith("https://"):
            return self.async_abort(reason="invalid_discovery")

        known = self.hass.config_entries.async_entry_for_domain_unique_id(
            DOMAIN, server_id
        )
        if known is not None and known.source != SOURCE_IGNORE:
            if known.data[CONF_URL] == url:
                return self.async_abort(reason="already_configured")
            # An id of its own, so ignoring this address leaves the entry alone
            await self.async_set_unique_id(f"{server_id} {url}")
            self._abort_if_unique_id_configured()
            self._known = known
            self._url = url
            self.context["title_placeholders"] = {"name": known.title}
            return await self.async_step_new_address()

        await self.async_set_unique_id(server_id)
        self._abort_if_unique_id_configured()
        if errors := await self._async_find(url):
            return self.async_abort(reason=errors["base"])
        if self._server_id != server_id:
            return self.async_abort(reason="wrong_server")
        self.context["title_placeholders"] = {"name": URL(url).host or url}
        return await self.async_step_pair()

    async def async_step_new_address(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Ask before a known server's saved address changes to an announced one."""
        errors: dict[str, str] = {}
        if user_input is not None:
            errors = await self._async_find(self._url)
            if not errors:
                if self._server_id != self._known.unique_id:
                    return self.async_abort(reason="wrong_server")
                return self.async_update_reload_and_abort(
                    self._known,
                    data_updates={CONF_URL: self._url},
                    reason="address_updated",
                )

        return self.async_show_form(
            step_id="new_address",
            description_placeholders={
                "name": self._known.title,
                "old_url": self._known.data[CONF_URL],
                "new_url": self._url,
            },
            errors=errors,
        )

    async def async_step_pair(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Pair with the server that was found, whose address the form shows."""
        errors: dict[str, str] = {}
        if user_input is not None:
            token, errors = await self._async_pair(user_input[CONF_CODE])
            if token:
                return self.async_create_entry(
                    title="Upkeep", data={CONF_URL: self._url, CONF_TOKEN: token}
                )

        return self.async_show_form(
            step_id="pair",
            data_schema=STEP_PAIR_SCHEMA,
            description_placeholders={"url": self._url},
            errors=errors,
        )

    async def async_step_reauth(
        self, entry_data: Mapping[str, Any]
    ) -> ConfigFlowResult:
        """Pair again when Upkeep stops taking the token."""
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Pair again with the same server, using a new code."""
        errors: dict[str, str] = {}
        entry = self._get_reauth_entry()
        if user_input is not None:
            result, errors = await self._async_pair_again(
                entry, entry.data[CONF_URL], user_input[CONF_CODE]
            )
            if result:
                return result

        return self.async_show_form(
            step_id="reauth_confirm",
            data_schema=STEP_PAIR_SCHEMA,
            description_placeholders={"url": entry.data[CONF_URL]},
            errors=errors,
        )

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Change the server's address, and pair again for a new token."""
        errors: dict[str, str] = {}
        entry = self._get_reconfigure_entry()
        if user_input is not None:
            result, errors = await self._async_pair_again(
                entry, user_input[CONF_URL], user_input[CONF_CODE]
            )
            if result:
                return result

        return self.async_show_form(
            step_id="reconfigure",
            data_schema=self.add_suggested_values_to_schema(
                STEP_RECONFIGURE_SCHEMA,
                {CONF_URL: (user_input or entry.data)[CONF_URL]},
            ),
            description_placeholders={"example_url": EXAMPLE_URL},
            errors=errors,
        )

    async def _async_find(self, address: str) -> dict[str, str]:
        """Read the server at an address, returning the form's errors."""
        try:
            url = parse_address(address)
        except ValueError:
            return {"base": "invalid_url"}
        try:
            health = await UpkeepClient(
                async_get_clientsession(self.hass), url
            ).health()
        except UpkeepError as err:
            LOGGER.debug("Couldn't read Upkeep's health: %s", err)
            if "://" not in address:
                return {"base": "cannot_connect_https"}
            return {"base": "cannot_connect"}
        except Exception:
            LOGGER.exception("Unexpected exception")
            return {"base": "unknown"}
        if health.id is None:
            return {"base": "update_upkeep"}
        self._url = url
        self._server_id = health.id
        return {}

    async def _async_pair(self, code: str) -> tuple[str | None, dict[str, str]]:
        """Trade a code for a token, returning it or the form's errors."""
        session = async_get_clientsession(self.hass)
        try:
            paired = await UpkeepClient(session, self._url).pair(
                code.strip(), TOKEN_NAME
            )
        except UpkeepPairingCodeError, UpkeepBadRequestError:
            return None, {"base": "invalid_code"}
        except UpkeepPairingKindError:
            return None, {"base": "wrong_kind"}
        except UpkeepError as err:
            LOGGER.debug("Couldn't pair with Upkeep: %s", err)
            return None, {"base": "cannot_connect"}
        except Exception:
            LOGGER.exception("Unexpected exception")
            return None, {"base": "unknown"}
        if paired.scope == SCOPE:
            return paired.secret, {}
        # A server that doesn't check the kind first has made a token by now
        try:
            await UpkeepClient(session, self._url, paired.secret).revoke()
        except UpkeepError as err:
            LOGGER.debug("Couldn't revoke a token of the wrong kind: %s", err)
            return None, {"base": "wrong_kind_token_left"}
        return None, {"base": "wrong_kind"}

    async def _async_pair_again(
        self, entry: ConfigEntry, address: str, code: str
    ) -> tuple[ConfigFlowResult | None, dict[str, str]]:
        """Pair an entry again, then revoke its old token with that token itself."""
        if errors := await self._async_find(address):
            return None, errors
        await self.async_set_unique_id(self._server_id)
        self._abort_if_unique_id_mismatch(reason="wrong_server")
        token, errors = await self._async_pair(code)
        if token is None:
            return None, errors

        old_token = entry.data[CONF_TOKEN]
        # Saved first: the new token must not be lost if revoking is cut short
        self.hass.config_entries.async_update_entry(
            entry, data={**entry.data, CONF_URL: self._url, CONF_TOKEN: token}
        )
        try:
            await UpkeepClient(
                async_get_clientsession(self.hass), self._url, old_token
            ).revoke()
        except UpkeepError as err:
            LOGGER.warning(
                "Couldn't revoke the old token. Remove it in Upkeep's Settings: %s", err
            )
        return self.async_update_reload_and_abort(entry), {}


class UpkeepOptionsFlow(OptionsFlowWithReload):
    """Choose how long to wait for a reply."""

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Show the options."""
        if user_input is not None:
            return self.async_create_entry(
                data={CONF_TIMEOUT: int(user_input[CONF_TIMEOUT])}
            )

        return self.async_show_form(
            step_id="init",
            data_schema=probatio.Schema(
                {
                    probatio.Required(
                        CONF_TIMEOUT,
                        default=self.config_entry.options.get(
                            CONF_TIMEOUT, DEFAULT_TIMEOUT
                        ),
                    ): NumberSelector(
                        NumberSelectorConfig(
                            min=MIN_TIMEOUT,
                            max=MAX_TIMEOUT,
                            step=1,
                            unit_of_measurement="s",
                            mode=NumberSelectorMode.BOX,
                        )
                    )
                }
            ),
            description_placeholders={
                "min": str(MIN_TIMEOUT),
                "max": str(MAX_TIMEOUT),
            },
        )
