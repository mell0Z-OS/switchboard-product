"""Polling the hub's display endpoint.

The screens ask the hub on this machine, over loopback, for what to show. The endpoint answers only a caller
whose socket address is loopback, so the URL is 127.0.0.1 and never the LAN address, and the machine's HTTP
proxy settings are not used. The hub's reply is a snapshot plus the events since a cursor: `since` is the
`next` of the last answer, and the first call asks from 0.

A hub with a TLS certificate answers https only, a hub without one http only, and this client does not know which
it is talking to. It starts with the scheme of its URL (http), keeps the one that last worked, and after a failed
poll tries the other one next time. On a loopback address (127.0.0.0/8, ::1, localhost) the https call does not
check the certificate, because the certificate names the customer's hostname, not 127.0.0.1, and the call never
leaves the machine. Any other host, which only `--url` can name, gets an ordinary verified connection. A redirect
is never followed (it would carry the unverified connection wherever the reply pointed); it counts as a failed poll.
"""
from __future__ import annotations

import ipaddress
import json
import logging
import ssl
import urllib.error
import urllib.parse
import urllib.request

log = logging.getLogger(__name__)

URL = "http://127.0.0.1:7420/api/display"
MAX_BODY = 1 << 20          # the body is a few KB; anything near a megabyte is not the hub talking

_OTHER = {"http": "https", "https": "http"}

_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
_tls.check_hostname = False           # off first: CERT_NONE is refused while it is on
_tls.verify_mode = ssl.CERT_NONE


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None                                         # the 3xx then surfaces as an HTTPError


# `_opener` is for loopback only: its https does not verify. `_verified` is for any other host.
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=_tls),
                                      _NoRedirect())
_verified = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())


def _is_loopback(url: str) -> bool:
    try:
        host = urllib.parse.urlsplit(url).hostname or ""
        return host == "localhost" or ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


class Client:
    """Asks the hub what is going on. `cursor` is the `next` of the last good body; `scheme` is what the next poll
    uses, the one that last worked (the URL's own to begin with)."""

    def __init__(self, url: str = URL, timeout: float = 1.5):
        self.url, self.timeout = url, timeout
        self.scheme = url.partition(":")[0].lower()
        self.cursor = 0
        self._down = False

    def poll(self) -> dict | None:
        """The hub's newest body, or None on any error at all (a refused connection, a timeout, a bad status, a
        reply that is not a JSON object, anything unexpected). The cursor moves only on a good body. A `next`
        below the cursor means the hub restarted and its numbers began again, so the cursor goes back to 0.
        """
        endpoint = self.url
        try:
            if self.scheme in _OTHER:                       # (a URL that is neither is left to fail as it is)
                endpoint = urllib.parse.urlunsplit(urllib.parse.urlsplit(self.url)._replace(scheme=self.scheme))
            opener = _opener if _is_loopback(self.url) else _verified
            with opener.open("%s?since=%d" % (endpoint, self.cursor), timeout=self.timeout) as r:
                raw = r.read(MAX_BODY + 1)
            if len(raw) > MAX_BODY:
                raise ValueError("the reply is over %d bytes" % MAX_BODY)
            body = json.loads(raw)
            if not isinstance(body, dict):
                raise ValueError("the reply is not a JSON object")
        except Exception as e:
            if isinstance(e, urllib.error.HTTPError):
                e.close()                                   # a bad status still holds the connection open
            self.scheme = _OTHER.get(self.scheme, self.scheme)
            if not self._down:
                self._down = True
                # %s, never %r: the repr of a UnicodeDecodeError holds the whole reply
                log.warning("the hub is not answering (%s): %s: %s", endpoint, type(e).__name__, e)
            return None
        if self._down:
            self._down = False
            log.info("the hub is answering again")
        nxt = body.get("next")
        if isinstance(nxt, int) and not isinstance(nxt, bool):
            self.cursor = 0 if nxt < self.cursor else nxt
        return body
