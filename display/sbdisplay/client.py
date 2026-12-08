"""Polling the hub's display endpoint.

The screens ask the hub on this machine, over loopback, for what to show. The endpoint answers only a caller
whose socket address is loopback, so the URL is 127.0.0.1 and never the LAN address, and the machine's HTTP
proxy settings are not used. The hub's reply is a snapshot plus the events since a cursor: `since` is the
`next` of the last answer, and the first call asks from 0.
"""
from __future__ import annotations

import json
import logging
import urllib.error
import urllib.request

log = logging.getLogger(__name__)

URL = "http://127.0.0.1:7420/api/display"
MAX_BODY = 1 << 20          # the body is a few KB; anything near a megabyte is not the hub talking

_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class Client:
    """Asks the hub what is going on. `cursor` is the `next` of the last good body."""

    def __init__(self, url: str = URL, timeout: float = 1.5):
        self.url, self.timeout = url, timeout
        self.cursor = 0
        self._down = False

    def poll(self) -> dict | None:
        """The hub's newest body, or None on any error at all (a refused connection, a timeout, a bad status, a
        reply that is not a JSON object, anything unexpected). The cursor moves only on a good body. A `next`
        below the cursor means the hub restarted and its numbers began again, so the cursor goes back to 0.
        """
        try:
            with _opener.open("%s?since=%d" % (self.url, self.cursor), timeout=self.timeout) as r:
                raw = r.read(MAX_BODY + 1)
            if len(raw) > MAX_BODY:
                raise ValueError("the reply is over %d bytes" % MAX_BODY)
            body = json.loads(raw)
            if not isinstance(body, dict):
                raise ValueError("the reply is not a JSON object")
        except Exception as e:
            if isinstance(e, urllib.error.HTTPError):
                e.close()                                   # a bad status still holds the connection open
            if not self._down:
                self._down = True
                # %s, never %r: the repr of a UnicodeDecodeError holds the whole reply
                log.warning("the hub is not answering (%s): %s: %s", self.url, type(e).__name__, e)
            return None
        if self._down:
            self._down = False
            log.info("the hub is answering again")
        nxt = body.get("next")
        if isinstance(nxt, int) and not isinstance(nxt, bool):
            self.cursor = 0 if nxt < self.cursor else nxt
        return body
