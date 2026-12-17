# SPDX-License-Identifier: Apache-2.0
"""A small HTTP client for the live cases: no redirects followed, a timeout on
every request, TLS verified (optionally against an extra CA file), and the
answer kept even when it is an error status."""

from __future__ import annotations

import http.client
import http.cookiejar
import json
import socket
import ssl
import urllib.error
import urllib.request
from dataclasses import dataclass
from email.message import Message


TIMED_OUT = "timed out"  # the prefix of a read timeout's error, and of nothing else


def read_timeout(error: str | None) -> bool:
    """The request was sent and no answer came in time (not fail closed). A connection
    that could not be made, a connect timeout included, is not one: it says nothing."""
    return (error or "").startswith(TIMED_OUT)


@dataclass
class Answer:
    status: int | None  # None: no answer within the timeout, or no connection
    headers: Message | None
    body: bytes
    error: str = ""

    @property
    def text(self) -> str:
        return self.body.decode("utf-8", "replace")

    def json(self):
        try:
            return json.loads(self.body)
        except ValueError:
            return None

    @property
    def location(self) -> str:
        return (self.headers.get("location") if self.headers else None) or ""

    @property
    def timed_out(self) -> bool:
        return self.status is None and read_timeout(self.error)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        return None


class Client:
    """``cookies=True`` keeps a cookie jar for the client's lifetime (one browser
    session, as the OAuth login flow needs)."""

    def __init__(
        self, timeout: float = 20.0, ca_file: str | None = None, insecure: bool = False, cookies: bool = False
    ):
        self.timeout = timeout
        ctx = ssl.create_default_context(cafile=ca_file) if ca_file else ssl.create_default_context()
        if insecure:
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        handlers: list = [_NoRedirect(), urllib.request.HTTPSHandler(context=ctx)]
        if cookies:
            handlers.append(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        self._opener = urllib.request.build_opener(*handlers)

    def request(
        self,
        method: str,
        url: str,
        headers: dict | None = None,
        body: bytes | str | dict | None = None,
        timeout: float | None = None,
    ) -> Answer:
        h = dict(headers or {})
        if isinstance(body, dict):
            body = json.dumps(body).encode()
            h.setdefault("content-type", "application/json")
        elif isinstance(body, str):
            body = body.encode()
        req = urllib.request.Request(url, data=body, method=method, headers=h)
        try:
            with self._opener.open(req, timeout=timeout or self.timeout) as r:
                return Answer(r.status, r.headers, r.read())
        except urllib.error.HTTPError as e:
            try:
                return Answer(e.code, e.headers, e.read() if e.fp else b"")
            except (TimeoutError, OSError, http.client.HTTPException) as body_error:
                return Answer(e.code, e.headers, b"", f"the error body was not read: {body_error}")
        except TimeoutError as e:
            return Answer(None, None, b"", f"{TIMED_OUT}: {e}")
        except (urllib.error.URLError, http.client.HTTPException, ConnectionError, OSError) as e:
            reason = getattr(e, "reason", e)
            msg = str(reason)
            if isinstance(reason, (socket.timeout, TimeoutError)):
                # urllib wraps a timeout while connecting or sending; a read timeout (the
                # server took the request and did not answer) comes bare, above
                msg = f"no connection (connect timeout): {reason}"
            return Answer(None, None, b"", msg)

    def get(self, url: str, **kw) -> Answer:
        return self.request("GET", url, **kw)

    def post(self, url: str, **kw) -> Answer:
        return self.request("POST", url, **kw)


def form(d: dict) -> tuple[dict, bytes]:
    from urllib.parse import urlencode

    return {"content-type": "application/x-www-form-urlencoded"}, urlencode(d).encode()
