import http.client
import json
import logging
import os
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

from sbdisplay import client as client_module
from sbdisplay.client import Client

# Keep the warnings these tests provoke off stderr (the ones that matter are checked with assertLogs).
logging.getLogger("sbdisplay").addHandler(logging.NullHandler())


class FakeHub:
    """A local HTTP server that answers each request from a script, one step per request.

    A step is ("status", 500), ("raw", b"..."), ("json", obj) or ("hang", seconds), which waits and then answers
    with an empty object, too late for a client that gave up. `paths` records every request target.
    """

    def __init__(self, script):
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
                    if kind == "status":
                        self.send_response(arg)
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
            self.assertIsNone(client.poll())
            self.assertIsNone(client.poll())
            self.assertIsNone(client.poll())
            self.assertEqual(client.cursor, 0)
            self.assertEqual(client.poll(), body)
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
            self.assertEqual([client.poll() for _ in range(3)], [None, None, None])
            self.assertEqual(client.cursor, 0)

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
        self.assertIsNone(Client("not a url").poll())

    def test_an_outage_is_logged_once_and_so_is_the_recovery(self):
        with FakeHub([("status", 500), ("status", 500), ("json", {"next": 1}), ("json", {"next": 2})]) as hub:
            client = Client(hub.url)
            with self.assertLogs("sbdisplay.client", level="INFO") as cm:
                for _ in range(4):
                    client.poll()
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


if __name__ == "__main__":
    unittest.main()
