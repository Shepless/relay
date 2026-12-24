#!/usr/bin/env python3
"""
Minimal Cloudflare-Access-verified reverse proxy from a loopback/bridge TCP port
to a local ttyd Unix domain socket on raw homeserver.

Security properties:
  - Runs as non-root user (e.g. shep) — never auto-root.
  - Binds strictly to a single private interface (e.g. cloudflare-net gateway 172.19.0.1:7681).
  - Independently verifies Cf-Access-Jwt-Assertion (header or CF_Authorization cookie)
    using RS256 against the Cloudflare Access JWKS endpoint, checking iss, aud, exp, nbf,
    sub and the allowed email list — the same rules as packages/server/src/auth/cloudflare.ts.
  - Refuses an upgrade whose browser Origin does not name the request's Host, so another site's page
    cannot open the shell with the visitor's Access cookie.
  - Connects upstream ONLY to a 0600 Unix domain socket (ttyd), stripping Cf-Access-* headers.
  - Supports full HTTP + WebSocket (101 Switching Protocols) bidirectional streaming.
"""

from __future__ import annotations

import asyncio
import base64
import ipaddress
import json
import os
import re
import signal
import socket
import sys
import time
import urllib.request
from urllib.parse import urlsplit
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa


# A token naming an unknown key refetches at most this often, whether the last attempt worked or not.
JWKS_REFETCH_SECONDS = 60


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _b64url_decode(segment: str) -> bytes:
    pad = "=" * ((4 - len(segment) % 4) % 4)
    return base64.urlsafe_b64decode(segment + pad)


def _b64url_uint(segment: str) -> int:
    return int.from_bytes(_b64url_decode(segment), "big")


def _extract_cookie(cookie_header: str, name: str) -> str | None:
    for part in cookie_header.split(";"):
        piece = part.strip()
        if not piece or "=" not in piece:
            continue
        k, v = piece.split("=", 1)
        if k.strip() == name:
            val = v.strip()
            if val:
                return val
    return None


def _is_own_origin(origin: str, host: str | None) -> bool:
    """Whether Origin names the request's own Host (default port aside), as isOwnOrigin does for Relay's /ws."""
    if not host or re.search(r"[\s/?#@\\]", host):
        return False
    try:
        page = urlsplit(origin)
        own = urlsplit(f"{page.scheme}://{host}")
        default = {"http": 80, "https": 443}.get(page.scheme)
        if default is None or not page.hostname:
            return False
        return (page.hostname, page.port or default) == (own.hostname, own.port or default)
    except ValueError:
        return False


class CfAccessVerifier:
    def __init__(
        self,
        team_domain: str,
        audience: str,
        allowed_emails: list[str] | None = None,
        jwks_url: str | None = None,
    ) -> None:
        clean_domain = team_domain.strip().removeprefix("https://").removeprefix("http://").rstrip("/")
        if not clean_domain or not audience.strip():
            raise ValueError("TERMINAL_CF_TEAM_DOMAIN and TERMINAL_CF_AUDIENCE are required")
        self.issuer = f"https://{clean_domain}"
        self.audience = audience.strip()
        self.allowed_emails = {e.strip().lower() for e in (allowed_emails or []) if e.strip()}
        self.jwks_url = jwks_url or f"{self.issuer}/cdn-cgi/access/certs"
        self._keys: dict[str, rsa.RSAPublicKey] = {}
        self._tried_at: float | None = None
        self._lock = asyncio.Lock()

    def _fetch_jwks_sync(self) -> dict[str, rsa.RSAPublicKey]:
        req = urllib.request.Request(self.jwks_url, headers={"Accept": "application/json", "User-Agent": "relay-host-terminal/1"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            if resp.status != 200:
                raise RuntimeError(f"JWKS fetch returned HTTP {resp.status}")
            payload = json.loads(resp.read().decode("utf-8"))
        out: dict[str, rsa.RSAPublicKey] = {}
        for jwk in payload.get("keys", []):
            if jwk.get("kty") != "RSA" or not jwk.get("kid") or not jwk.get("n") or not jwk.get("e"):
                continue
            pub = rsa.RSAPublicNumbers(_b64url_uint(jwk["e"]), _b64url_uint(jwk["n"])).public_key()
            out[str(jwk["kid"])] = pub
        return out

    async def _get_key(self, kid: str) -> rsa.RSAPublicKey | None:
        if kid in self._keys:
            return self._keys[kid]
        async with self._lock:
            if kid not in self._keys:
                now = time.monotonic()
                if self._tried_at is None or now - self._tried_at >= JWKS_REFETCH_SECONDS:
                    self._tried_at = now
                    self._keys = await asyncio.to_thread(self._fetch_jwks_sync)
            return self._keys.get(kid)

    async def verify_headers(self, headers: dict[str, str]) -> tuple[bool, str]:
        token = headers.get("cf-access-jwt-assertion", "").strip()
        if not token:
            cookie = headers.get("cookie", "")
            token = _extract_cookie(cookie, "CF_Authorization") or ""
        if not token:
            return False, "Missing Cloudflare Access JWT"

        parts = token.split(".")
        if len(parts) != 3:
            return False, "Malformed JWT"
        try:
            header = json.loads(_b64url_decode(parts[0]).decode("utf-8"))
            payload = json.loads(_b64url_decode(parts[1]).decode("utf-8"))
            sig = _b64url_decode(parts[2])
        except Exception:
            return False, "Invalid JWT encoding"

        if not isinstance(header, dict) or not isinstance(payload, dict):
            return False, "Invalid JWT encoding"

        if header.get("alg") != "RS256" or not isinstance(header.get("kid"), str):
            return False, "Unsupported JWT algorithm or missing kid"

        try:
            key = await self._get_key(header["kid"])
        except Exception as exc:
            return False, f"JWKS lookup failed: {exc}"
        if key is None:
            return False, "Unknown signing key"

        signing_input = f"{parts[0]}.{parts[1]}".encode("ascii")
        try:
            key.verify(sig, signing_input, padding.PKCS1v15(), hashes.SHA256())
        except InvalidSignature:
            return False, "Invalid JWT signature"

        now = time.time()
        exp = payload.get("exp")
        if not _is_number(exp) or not exp > now:
            return False, "JWT expired"
        if "nbf" in payload and not (_is_number(payload["nbf"]) and payload["nbf"] <= now):
            return False, "JWT not yet valid"
        if not isinstance(payload.get("sub"), str):
            return False, "JWT subject missing"
        if payload.get("iss") != self.issuer:
            return False, "JWT issuer mismatch"

        aud = payload.get("aud")
        aud_list = aud if isinstance(aud, list) else [aud]
        if self.audience not in aud_list:
            return False, "JWT audience mismatch"

        claimed = payload.get("email")
        email = claimed.lower() if isinstance(claimed, str) else ""
        if self.allowed_emails and email not in self.allowed_emails:
            return False, "Email not authorized"

        return True, email or "authenticated"


def _parse_http_head(raw: bytes) -> tuple[str, str, str, list[tuple[str, str]], dict[str, str]] | None:
    try:
        text = raw.decode("iso-8859-1")
    except Exception:
        return None
    lines = text.split("\r\n")
    if not lines or not lines[0]:
        return None
    req_parts = lines[0].split(" ", 2)
    if len(req_parts) != 3:
        return None
    method, target, version = req_parts
    ordered: list[tuple[str, str]] = []
    lowered: dict[str, str] = {}
    for line in lines[1:]:
        if not line or ":" not in line:
            continue
        k, v = line.split(":", 1)
        k_clean = k.strip()
        v_clean = v.strip()
        ordered.append((k_clean, v_clean))
        kl = k_clean.lower()
        if kl in lowered and kl == "cookie":
            lowered[kl] = f"{lowered[kl]}; {v_clean}"
        else:
            lowered[kl] = v_clean
    return method, target, version, ordered, lowered


async def _write_http_response(
    writer: asyncio.StreamWriter,
    status: int,
    reason: str,
    body: bytes,
    content_type: str = "application/json; charset=utf-8",
    extra_headers: dict[str, str] | None = None,
) -> None:
    hdrs = [
        f"HTTP/1.1 {status} {reason}",
        f"Content-Type: {content_type}",
        f"Content-Length: {len(body)}",
        "Cache-Control: no-store",
        "X-Content-Type-Options: nosniff",
        "X-Frame-Options: SAMEORIGIN",
        "Content-Security-Policy: frame-ancestors 'self'",
        "Connection: close",
    ]
    for k, v in (extra_headers or {}).items():
        hdrs.append(f"{k}: {v}")
    writer.write(("\r\n".join(hdrs) + "\r\n\r\n").encode("iso-8859-1") + body)
    await writer.drain()


async def _pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        while True:
            chunk = await reader.read(65536)
            if not chunk:
                break
            writer.write(chunk)
            await writer.drain()
    except (ConnectionError, BrokenPipeError, asyncio.CancelledError):
        pass
    finally:
        try:
            if writer.can_write_eof():
                writer.write_eof()
        except Exception:
            pass


async def _pipe_upstream_response(
    up_reader: asyncio.StreamReader,
    client_writer: asyncio.StreamWriter,
) -> None:
    """Injects framing & no-store headers on the first HTTP response head, then streams raw bytes (HTTP + WS)."""
    try:
        head_buf = bytearray()
        while b"\r\n\r\n" not in head_buf:
            chunk = await up_reader.read(4096)
            if not chunk:
                if head_buf:
                    client_writer.write(head_buf)
                    await client_writer.drain()
                return
            head_buf.extend(chunk)
            if len(head_buf) > 65536:
                client_writer.write(head_buf)
                await client_writer.drain()
                await _pipe(up_reader, client_writer)
                return

        sep = head_buf.index(b"\r\n\r\n")
        head_bytes = bytes(head_buf[:sep])
        rest = bytes(head_buf[sep + 4 :])
        lines = head_bytes.decode("iso-8859-1").split("\r\n")
        status_line = lines[0]
        filtered: list[str] = [status_line]
        for line in lines[1:]:
            lower = line.lower()
            if lower.startswith(("x-frame-options:", "content-security-policy:", "cache-control:")):
                continue
            filtered.append(line)
        # Keep frame-ancestors restricted to same-origin Relay UI, and never cache terminal HTML/tokens
        filtered.append("X-Frame-Options: SAMEORIGIN")
        filtered.append("Content-Security-Policy: frame-ancestors 'self'")
        filtered.append("Cache-Control: no-store")
        out = ("\r\n".join(filtered) + "\r\n\r\n").encode("iso-8859-1") + rest
        client_writer.write(out)
        await client_writer.drain()
        await _pipe(up_reader, client_writer)
    except (ConnectionError, BrokenPipeError, asyncio.CancelledError):
        pass
    finally:
        try:
            if client_writer.can_write_eof():
                client_writer.write_eof()
        except Exception:
            pass


class HostTerminalProxy:
    def __init__(
        self,
        bind_host: str,
        bind_port: int,
        socket_path: str,
        verifier: CfAccessVerifier,
        base_path: str = "/terminal",
        allow_cidr: str | None = None,
        tmux_session: str = "host",
    ) -> None:
        self.bind_host = bind_host
        self.bind_port = bind_port
        self.socket_path = socket_path
        self.verifier = verifier
        self.base_path = base_path.rstrip("/") or "/terminal"
        self.allow_net = ipaddress.ip_network(allow_cidr, strict=False) if allow_cidr else None
        self.tmux_session = tmux_session
        self.server: asyncio.AbstractServer | None = None

    def _ip_allowed(self, peer_ip: str) -> bool:
        if self.allow_net is None:
            return True
        try:
            return ipaddress.ip_address(peer_ip) in self.allow_net
        except ValueError:
            return False

    async def _check_upstream_socket(self) -> bool:
        if not os.path.exists(self.socket_path):
            return False
        try:
            _, writer = await asyncio.wait_for(asyncio.open_unix_connection(self.socket_path), timeout=2.0)
            writer.close()
            await writer.wait_closed()
            return True
        except Exception:
            return False

    async def _handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        peer = writer.get_extra_info("peername")
        peer_ip = peer[0] if isinstance(peer, tuple) and peer else ""
        try:
            if peer_ip and not self._ip_allowed(peer_ip):
                await _write_http_response(writer, 403, "Forbidden", json.dumps({"ok": False, "error": "Source IP not allowed"}).encode())
                return

            buf = bytearray()
            while b"\r\n\r\n" not in buf:
                chunk = await asyncio.wait_for(reader.read(4096), timeout=15.0)
                if not chunk:
                    return
                buf.extend(chunk)
                if len(buf) > 65536:
                    await _write_http_response(writer, 431, "Request Header Fields Too Large", b'{"ok":false}')
                    return

            sep = buf.index(b"\r\n\r\n")
            head_raw = bytes(buf[:sep])
            leftover = bytes(buf[sep + 4 :])
            parsed = _parse_http_head(head_raw)
            if not parsed:
                await _write_http_response(writer, 400, "Bad Request", b'{"ok":false,"error":"Malformed HTTP request"}')
                return

            method, target, version, ordered_headers, lowered_headers = parsed
            path_only = target.split("?", 1)[0]

            ok, detail = await self.verifier.verify_headers(lowered_headers)
            if not ok:
                await _write_http_response(writer, 401, "Unauthorized", json.dumps({"ok": False, "error": detail}).encode())
                return

            # No Origin means no browser page sent it. Any Upgrade is checked, however its value is spelled.
            origin = lowered_headers.get("origin")
            if "upgrade" in lowered_headers and origin is not None and not _is_own_origin(origin, lowered_headers.get("host")):
                await _write_http_response(writer, 403, "Forbidden", b'{"ok":false,"error":"Cross-site request refused"}')
                return

            if path_only == f"{self.base_path}/health":
                up = await self._check_upstream_socket()
                payload = {
                    "ok": up,
                    "host": socket.gethostname(),
                    "session": self.tmux_session,
                    **({} if up else {"error": "Host ttyd socket is not accepting connections"}),
                }
                await _write_http_response(
                    writer,
                    200 if up else 503,
                    "OK" if up else "Service Unavailable",
                    json.dumps(payload).encode("utf-8"),
                )
                return

            if path_only == self.base_path:
                await _write_http_response(
                    writer,
                    302,
                    "Found",
                    b"",
                    content_type="text/plain; charset=utf-8",
                    extra_headers={"Location": f"{self.base_path}/"},
                )
                return

            if not path_only.startswith(f"{self.base_path}/"):
                await _write_http_response(writer, 404, "Not Found", b'{"ok":false,"error":"Not found"}')
                return

            try:
                up_reader, up_writer = await asyncio.wait_for(asyncio.open_unix_connection(self.socket_path), timeout=3.0)
            except Exception:
                await _write_http_response(
                    writer,
                    503,
                    "Service Unavailable",
                    json.dumps({"ok": False, "error": "Host terminal backend (ttyd) is unavailable"}).encode(),
                )
                return

            # Rebuild request head stripping Cloudflare Access assertions & forcing close for plain HTTP
            is_upgrade = lowered_headers.get("upgrade", "").lower() == "websocket"
            rebuilt = [f"{method} {target} {version}"]
            for k, v in ordered_headers:
                kl = k.lower()
                if kl.startswith("cf-access-"):
                    continue
                if kl == "cookie":
                    # Strip CF_Authorization cookie from upstream ttyd
                    kept_cookies = [c.strip() for c in v.split(";") if c.strip() and not c.strip().startswith("CF_Authorization=")]
                    if not kept_cookies:
                        continue
                    v = "; ".join(kept_cookies)
                if not is_upgrade and kl == "connection":
                    continue
                rebuilt.append(f"{k}: {v}")
            if not is_upgrade:
                rebuilt.append("Connection: close")

            up_writer.write(("\r\n".join(rebuilt) + "\r\n\r\n").encode("iso-8859-1") + leftover)
            await up_writer.drain()

            t1 = asyncio.create_task(_pipe(reader, up_writer))
            t2 = asyncio.create_task(_pipe_upstream_response(up_reader, writer))
            await asyncio.gather(t1, t2, return_exceptions=True)
            try:
                up_writer.close()
                await up_writer.wait_closed()
            except Exception:
                pass
        except asyncio.TimeoutError:
            pass
        except Exception as exc:
            sys.stderr.write(f"[host-terminal-proxy] connection error: {exc}\n")
        finally:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass

    async def start(self) -> tuple[str, int]:
        self.server = await asyncio.start_server(self._handle_client, host=self.bind_host, port=self.bind_port)
        sock = self.server.sockets[0]
        addr = sock.getsockname()
        return str(addr[0]), int(addr[1])

    async def stop(self) -> None:
        if self.server is not None:
            self.server.close()
            await self.server.wait_closed()
            self.server = None


async def _main() -> None:
    bind_host = os.environ.get("TERMINAL_BIND_HOST", "127.0.0.1").strip()
    bind_port = int(os.environ.get("TERMINAL_BIND_PORT", "7681"))
    socket_path = os.environ.get("TERMINAL_SOCKET", "/run/homeserver-terminal/ttyd.sock").strip()
    base_path = os.environ.get("TERMINAL_BASE_PATH", "/terminal").strip()
    allow_cidr = os.environ.get("TERMINAL_ALLOW_CIDR", "").strip() or None
    tmux_session = os.environ.get("TERMINAL_TMUX_SESSION", "host").strip() or "host"
    team_domain = os.environ.get("TERMINAL_CF_TEAM_DOMAIN", "").strip()
    audience = os.environ.get("TERMINAL_CF_AUDIENCE", "").strip()
    allowed_emails = [e.strip() for e in os.environ.get("TERMINAL_CF_ALLOWED_EMAILS", "").split(",") if e.strip()]
    jwks_url = os.environ.get("TERMINAL_CF_JWKS_URL", "").strip() or None

    if bind_host in ("0.0.0.0", "::"):
        raise SystemExit("Refusing to bind host-terminal-proxy to wildcard address; bind a loopback or bridge gateway IP.")

    verifier = CfAccessVerifier(team_domain, audience, allowed_emails, jwks_url=jwks_url)
    proxy = HostTerminalProxy(
        bind_host=bind_host,
        bind_port=bind_port,
        socket_path=socket_path,
        verifier=verifier,
        base_path=base_path,
        allow_cidr=allow_cidr,
        tmux_session=tmux_session,
    )
    host, port = await proxy.start()
    print(f"[host-terminal-proxy] listening on http://{host}:{port}{base_path}/ -> {socket_path}", flush=True)

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop_event.set)
    await stop_event.wait()
    await proxy.stop()


if __name__ == "__main__":
    asyncio.run(_main())
