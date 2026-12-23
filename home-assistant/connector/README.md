# upkeep-connector

An async Python client for an [Upkeep](https://github.com/timmo001/upkeep)
server. It's what
[Upkeep's Home Assistant integration](https://github.com/timmo001/ha-integration-upkeep)
uses.

It pairs with a one-time code, sends requests and follows their replies, reads
and follows what's waiting and running, and revokes its own token. It uses
Upkeep's plain HTTP routes only, over an `aiohttp` session you give it.

```python
import aiohttp
from upkeepconnector import UpkeepClient

URL = "https://upkeep.example.com"

async with aiohttp.ClientSession() as session:
    paired = await UpkeepClient(session, URL).pair("ABCDEFGH", "My app")
    client = UpkeepClient(session, URL, paired.secret)

    async for status in client.statuses():
        print(len(status.open), "decisions waiting")
```

Make the code in Upkeep's Settings, for Home Assistant. It works once, for ten
minutes.

- A stream ends when the server closes it, such as when it restarts. Connect
  again to carry on. `messages(after=...)` replays what you missed.
- A server without a route raises `UpkeepNotFoundError`. That's how to find out
  whether it has a feature, as its versions can't be compared.
- Send words again only after `UpkeepUnavailableError`. After any other error
  Upkeep may already have them.

Versions match Upkeep's releases, with gaps where the client didn't change.
