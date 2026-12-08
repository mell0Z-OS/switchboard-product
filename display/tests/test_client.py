import http.client
import io
import json
import logging
import os
import shutil
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from sbdisplay import client as client_module
from sbdisplay.client import Client

# Keep the warnings these tests provoke off stderr (the ones that matter are checked with assertLogs).
logging.getLogger("sbdisplay").addHandler(logging.NullHandler())


def make_certificate(directory):
    """A self-signed certificate and key for a name that is not 127.0.0.1, as a customer's hub has."""
    cert, key = os.path.join(directory, "cert.pem"), os.path.join(directory, "key.pem")
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
                    "-nodes", "-days", "1", "-subj", "/CN=hub.customer.example", "-keyout", key, "-out", cert],
                   check=True, capture_output=True)
    return cert, key


def poll_http(client):
    """One poll over http. A failed poll makes the next one try https; the tests that script a plain http hub
    through a run of failures are about the answers, not the scheme."""
    client.scheme = "http"
    return client.poll()


class FakeHub:
    """A local HTTP server that answers each request from a script, one step per request.

    A step is ("status", 500), ("raw", b"..."), ("json", obj), ("redirect", (302, url)) or ("hang", seconds), which
    waits and then answers with an empty object, too late for a client that gave up. `paths` records every request target. `tls` is a
    (certificate, key) pair: the server then answers https only, as a hub with a certificate does.
    """

    def __init__(self, script, tls=None):
        self.script, self.paths = list(script), []
        hub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                hub.paths.append(self.path)
                kind, arg = hub.script.pop(0) if hub.script else ("status", 404)
                try:
                    if kind == "hang":
                        time.sleep(arg)
                        kind, arg = "json", {}
                    if kind in ("status", "redirect"):
                        self.send_response(arg if kind == "status" else arg[0])
                        if kind == "redirect":
                            self.send_header("Location", arg[1])
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    body = arg if kind == "raw" else json.dumps(arg).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                except OSError:
                    pass                      # the client gave up on us

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        if tls:
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(*tls)
            self.server.socket = context.wrap_socket(self.server.socket, server_side=True)
        self.url = "http://127.0.0.1:%d/api/display" % self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


class ClientTests(unittest.TestCase):
    def test_survives_bad_responses_and_moves_the_cursor_only_on_a_good_body(self):
        body = {"site": "Home", "events": [{"seq": 4}], "next": 5}
        with FakeHub([("status", 500), ("raw", b"not json"), ("hang", 0.6), ("json", body)]) as hub:
            client = Client(hub.url, timeout=0.2)
            self.assertIsNone(poll_http(client))
            self.assertIsNone(poll_http(client))
            self.assertIsNone(poll_http(client))
            self.assertEqual(client.cursor, 0)
            self.assertEqual(poll_http(client), body)
            self.assertEqual(client.cursor, 5)
            self.assertEqual(hub.paths, ["/api/display?since=0"] * 4)

    def test_asks_for_events_since_the_cursor_it_was_given(self):
        with FakeHub([("json", {"next": 5}), ("json", {"next": 9})]) as hub:
            client = Client(hub.url)
            client.poll()
            client.poll()
            self.assertEqual(hub.paths, ["/api/display?since=0", "/api/display?since=5"])
            self.assertEqual(client.cursor, 9)

    def test_a_next_below_the_cursor_means_the_hub_restarted_and_resets_it(self):
        with FakeHub([("json", {"next": 50}), ("json", {"next": 3}), ("json", {"next": 3})]) as hub:
            client = Client(hub.url)
            client.poll()
            self.assertEqual(client.cursor, 50)
            self.assertEqual(client.poll(), {"next": 3})     # the body is still handed on
            self.assertEqual(client.cursor, 0)
            client.poll()
            self.assertEqual(hub.paths[-1], "/api/display?since=0")
            self.assertEqual(client.cursor, 3)

    def test_the_same_next_is_not_a_restart(self):
        with FakeHub([("json", {"next": 7}), ("json", {"next": 7})]) as hub:
            client = Client(hub.url)
            client.poll()
            client.poll()
            self.assertEqual(client.cursor, 7)

    def test_a_body_that_is_not_an_object_is_an_error(self):
        with FakeHub([("json", [1, 2]), ("json", "hi"), ("json", None)]) as hub:
            client = Client(hub.url)
            self.assertEqual([poll_http(client) for _ in range(3)], [None, None, None])
            self.assertEqual(client.cursor, 0)
            self.assertEqual(hub.script, [])                   # all three were read and refused

    def test_a_next_that_is_not_a_number_leaves_the_cursor_alone(self):
        with FakeHub([("json", {"next": 6}), ("json", {"next": "x"}), ("json", {"next": True}), ("json", {})]) as hub:
            client = Client(hub.url)
            client.poll()
            for _ in range(3):
                self.assertIsInstance(client.poll(), dict)
            self.assertEqual(client.cursor, 6)

    def test_a_body_that_is_far_too_big_is_an_error(self):
        with FakeHub([("raw", b'{"x": "' + b"a" * (2 << 20) + b'"}')]) as hub:
            self.assertIsNone(Client(hub.url).poll())

    def test_any_exception_at_all_gives_none_and_is_logged_by_type(self):
        for error in (RuntimeError("boom"), TypeError("odd"), http.client.BadStatusLine("x"), KeyError("k")):
            with self.subTest(error=type(error).__name__):
                client = Client("http://127.0.0.1:9/x")
                with mock.patch.object(client_module._opener, "open", side_effect=error), \
                        self.assertLogs("sbdisplay.client", level="WARNING") as cm:
                    self.assertIsNone(client.poll())
                    self.assertIsNone(client.poll())
                self.assertEqual(client.cursor, 0)
                self.assertEqual(len(cm.records), 1)                      # once, not once a poll
                self.assertIn(type(error).__name__, cm.records[0].getMessage())

    def test_a_reply_that_is_not_text_is_logged_without_its_bytes(self):
        with FakeHub([("raw", b"\xff" * 5000)]) as hub:                    # the repr of this error would hold all 5000
            with self.assertLogs("sbdisplay.client", level="WARNING") as cm:
                self.assertIsNone(Client(hub.url).poll())
        message = cm.records[0].getMessage()
        self.assertIn("UnicodeDecodeError", message)
        self.assertLess(len(message), 300)

    def test_a_hub_that_is_not_listening_gives_none(self):
        with FakeHub([]) as hub:
            url = hub.url
        self.assertIsNone(Client(url, timeout=0.5).poll())

    def test_a_bad_url_gives_none(self):
        for url in ("not a url", "http://[::1", ""):
            with self.subTest(url=url):
                client = Client(url)
                self.assertIsNone(client.poll())
                self.assertIsNone(client.poll())

    def test_an_outage_is_logged_once_and_so_is_the_recovery(self):
        with FakeHub([("status", 500), ("status", 500), ("json", {"next": 1}), ("json", {"next": 2})]) as hub:
            client = Client(hub.url)
            with self.assertLogs("sbdisplay.client", level="INFO") as cm:
                for _ in range(4):
                    poll_http(client)
            self.assertEqual(len(cm.records), 2)
            self.assertIn("not answering", cm.records[0].getMessage())
            self.assertIn("answering again", cm.records[1].getMessage())

    def test_environment_proxies_are_ignored(self):
        with FakeHub([("json", {"next": 1})]) as hub:
            with mock.patch.dict(os.environ, {"http_proxy": "http://127.0.0.1:9", "HTTP_PROXY": "http://127.0.0.1:9"}):
                self.assertEqual(Client(hub.url).poll(), {"next": 1})

    def test_the_default_is_the_loopback_endpoint(self):
        self.assertEqual(Client().url, "http://127.0.0.1:7420/api/display")
        self.assertEqual(Client().timeout, 1.5)
        self.assertEqual(Client().scheme, "http")


class SchemeTests(unittest.TestCase):
    """A hub with a certificate answers https only, one without it http only: the client finds out which."""

    def fake_hub(self, up):
        """An `_opener.open` for a hub answering only the schemes in `up` (a set it is free to change). Records
        each (url, timeout) in `calls`."""
        self.calls = []

        def open_(url, timeout=None):
            self.calls.append((url, timeout))
            if url.partition(":")[0] not in up:
                raise urllib.error.URLError(ConnectionRefusedError(111, "Connection refused"))
            return io.BytesIO(json.dumps({"next": len(self.calls)}).encode())
        return open_

    def test_a_failed_poll_is_followed_by_the_other_scheme_and_the_one_that_worked_is_kept(self):
        up = {"https"}
        client = Client()
        with mock.patch.object(client_module._opener, "open", side_effect=self.fake_hub(up)):
            results = [client.poll() for _ in range(3)]               # http refused, then https answers, twice
            self.assertEqual([r is not None for r in results], [False, True, True])
            self.assertEqual(client.scheme, "https")
            up.clear()
            up.add("http")                                            # the hub comes back without a certificate
            results = [client.poll() for _ in range(3)]               # https refused, then http answers, twice
            self.assertEqual([r is not None for r in results], [False, True, True])
            self.assertEqual(client.scheme, "http")
        schemes = [url.partition(":")[0] for url, _ in self.calls]
        self.assertEqual(schemes, ["http", "https", "https", "https", "http", "http"])

    def test_the_other_scheme_keeps_host_port_path_query_and_timeout(self):
        client = Client("http://127.0.0.1:7420/api/display", timeout=1.5)
        with mock.patch.object(client_module._opener, "open", side_effect=self.fake_hub({"https"})):
            client.poll()
            client.poll()
            client.poll()
        self.assertEqual(self.calls, [("http://127.0.0.1:7420/api/display?since=0", 1.5),
                                      ("https://127.0.0.1:7420/api/display?since=0", 1.5),
                                      ("https://127.0.0.1:7420/api/display?since=2", 1.5)])

    def test_a_hub_that_answers_on_http_is_not_moved_off_it(self):
        client = Client()
        with mock.patch.object(client_module._opener, "open", side_effect=self.fake_hub({"http"})):
            for _ in range(4):
                self.assertIsNotNone(client.poll())
        self.assertEqual({url.partition(":")[0] for url, _ in self.calls}, {"http"})

    def test_a_hub_that_is_down_is_tried_on_both_schemes_in_turn(self):
        client = Client()
        with mock.patch.object(client_module._opener, "open", side_effect=self.fake_hub(set())):
            for _ in range(4):
                self.assertIsNone(client.poll())
        self.assertEqual([url.partition(":")[0] for url, _ in self.calls], ["http", "https", "http", "https"])

    def test_the_outage_log_names_the_address_that_failed_and_says_it_once(self):
        client = Client()
        with mock.patch.object(client_module._opener, "open", side_effect=self.fake_hub(set())), \
                self.assertLogs("sbdisplay.client", level="WARNING") as cm:
            for _ in range(3):
                client.poll()
        self.assertEqual(len(cm.records), 1)
        self.assertIn("http://127.0.0.1:7420/api/display", cm.records[0].getMessage())

    def test_https_does_not_check_the_certificate(self):
        tls = client_module._tls
        self.assertEqual(tls.verify_mode, ssl.CERT_NONE)
        self.assertFalse(tls.check_hostname)

    @unittest.skipUnless(shutil.which("openssl"), "needs the openssl command to make a certificate")
    def test_against_a_real_tls_hub_whose_certificate_is_for_another_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            cert, key = make_certificate(tmp)
            with FakeHub([("json", {"next": 3}), ("json", {"next": 4})], tls=(cert, key)) as hub:
                client = Client(hub.url, timeout=2)
                self.assertIsNone(client.poll())                      # http to a TLS port
                self.assertEqual(client.scheme, "https")
                self.assertEqual(client.poll(), {"next": 3})          # https, certificate unchecked
                self.assertEqual(client.poll(), {"next": 4})
                self.assertEqual(client.scheme, "https")
                self.assertEqual(hub.paths, ["/api/display?since=0", "/api/display?since=3"])
            self.assertIsNone(client.poll())                          # the hub has gone
            self.assertEqual(client.scheme, "http")


    def test_a_redirect_is_never_followed(self):
        for code in (301, 302, 303, 307, 308):
            with self.subTest(code=code), FakeHub([("json", {"next": 1})]) as target:
                with FakeHub([("redirect", (code, target.url))]) as hub:
                    client = Client(hub.url)
                    with self.assertLogs("sbdisplay.client", level="WARNING") as cm:
                        self.assertIsNone(client.poll())
                    self.assertEqual(hub.paths, ["/api/display?since=0"])
                    self.assertEqual(target.paths, [])                # nothing reached where it pointed
                    self.assertEqual(client.cursor, 0)
                    self.assertIn("HTTPError", cm.records[0].getMessage())

    def test_the_unverified_connection_is_for_loopback_hosts_only(self):
        loopback = ("http://127.0.0.1:7420/api/display", "https://127.0.0.1:7420/api/display", "http://127.5.5.5/x",
                    "http://[::1]:7420/api/display", "http://localhost:7420/api/display", "https://LOCALHOST/x")
        elsewhere = ("https://hub.customer.example:7420/api/display", "http://192.168.1.5:7420/api/display",
                     "https://10.0.0.1/x", "http://127.0.0.1.evil.example/x", "http://localhost.evil.example/x",
                     "https://127.0.0.1@evil.example/x", "http://[::ffff:8.8.8.8]/x", "http://0.0.0.0:7420/x",
                     "https://127.1/x", "http:///x")
        for url in loopback + elsewhere:
            with self.subTest(url=url), \
                    mock.patch.object(client_module._opener, "open", side_effect=OSError("loopback")) as loop, \
                    mock.patch.object(client_module._verified, "open", side_effect=OSError("verified")) as strict:
                Client(url).poll()
                self.assertEqual((loop.call_count, strict.call_count), (1, 0) if url in loopback else (0, 1))

    @unittest.skipUnless(shutil.which("openssl"), "needs the openssl command to make a certificate")
    def test_a_host_that_is_not_loopback_has_its_certificate_checked(self):
        with tempfile.TemporaryDirectory() as tmp:
            with FakeHub([("json", {"next": 1})], tls=make_certificate(tmp)) as hub:
                address = hub.url.replace("http://", "https://")
                with self.assertRaises(urllib.error.URLError) as raised:
                    client_module._verified.open(address, timeout=2)
                self.assertIn("CERTIFICATE_VERIFY_FAILED", str(raised.exception))
                self.assertEqual(hub.paths, [])                         # refused before a request was sent
                self.assertEqual(Client(address, timeout=2).poll(), {"next": 1})   # the same hub, called as loopback


if __name__ == "__main__":
    unittest.main()
