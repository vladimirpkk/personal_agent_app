"""CLI entrypoint for `lark-gateway`: login (QR / cookie), status, and serve."""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

import uvicorn

from .backend import LarkxTransportBackend, resolve_credentials_path, run_cookie_import, run_qr_login
from .hub import GatewayEventHub
from .server import create_gateway_app
from .store import GatewayStore


def _default_data_dir() -> Path:
    return Path(os.environ.get("LARK_GATEWAY_DATA_DIR", "./data/lark-gateway")).expanduser().resolve()


def cmd_login(args: argparse.Namespace) -> int:
    data_dir = Path(args.data_dir).expanduser().resolve()
    cred_path = resolve_credentials_path(data_dir, args.account)
    if args.cookie:
        cookie_str = args.cookie
        if cookie_str == "-":
            cookie_str = sys.stdin.read().strip()
        msg = run_cookie_import(cred_path, cookie_str, region=args.region)
        print(f"Cookie imported successfully ({cred_path}): {msg}")
        return 0
    msg = run_qr_login(cred_path, region=args.region)
    print(f"QR login succeeded ({cred_path}): {msg}")
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    data_dir = Path(args.data_dir).expanduser().resolve()
    cred_path = resolve_credentials_path(data_dir, args.account)
    store = GatewayStore(data_dir / f"{args.account}.db")
    hub = GatewayEventHub()
    backend = LarkxTransportBackend(
        account_id=args.account,
        credentials_path=cred_path,
        store=store,
        hub=hub,
        region=args.region,
    )
    status = backend.auth_status()
    store.close()
    for k, v in status.items():
        print(f"{k}: {v}")
    return 0 if status.get("authenticated") else 1


def cmd_serve(args: argparse.Namespace) -> int:
    data_dir = Path(args.data_dir).expanduser().resolve()
    data_dir.mkdir(parents=True, exist_ok=True)
    cred_path = resolve_credentials_path(data_dir, args.account)
    token = args.token or os.environ.get("LARK_GATEWAY_TOKEN") or None
    if not token and not args.allow_unauthenticated:
        print(
            "ERROR: LARK_GATEWAY_TOKEN (or --token) is required unless --allow-unauthenticated is set.",
            file=sys.stderr,
        )
        return 2

    store = GatewayStore(data_dir / f"{args.account}.db")
    hub = GatewayEventHub()
    backend = LarkxTransportBackend(
        account_id=args.account,
        credentials_path=cred_path,
        store=store,
        hub=hub,
        region=args.region,
        catchup_enabled=not args.no_catchup,
    )
    app = create_gateway_app(backend=backend, hub=hub, auth_token=token, auto_start_backend=True)
    try:
        uvicorn.run(app, host=args.host, port=args.port, log_level=args.log_level)
    finally:
        store.close()
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="lark-gateway",
        description="Credential-isolated Feishu/Lark transport gateway wrapping LarkAgentX (larkx).",
    )
    p.add_argument("--data-dir", default=str(_default_data_dir()), help="Directory for isolated credentials & cache DB.")
    p.add_argument("--account", default=os.environ.get("LARK_GATEWAY_ACCOUNT", "default"), help="Account identifier.")
    p.add_argument("--region", default=os.environ.get("LARK_GATEWAY_REGION", "feishu"), choices=["feishu", "lark"])

    sub = p.add_subparsers(dest="command", required=True)

    p_login = sub.add_parser("login", help="Authenticate personal Feishu/Lark account (QR code or cookie import).")
    p_login.add_argument("--cookie", default="", help="Raw Cookie header string (or '-' to read from stdin). Omit for QR login.")
    p_login.set_defaults(func=cmd_login)

    p_status = sub.add_parser("status", help="Inspect credential validity without echoing secrets.")
    p_status.set_defaults(func=cmd_status)

    p_serve = sub.add_parser("serve", help="Run loopback HTTP + WS transport gateway.")
    p_serve.add_argument("--host", default=os.environ.get("LARK_GATEWAY_HOST", "127.0.0.1"))
    p_serve.add_argument("--port", type=int, default=int(os.environ.get("LARK_GATEWAY_PORT", "8781")))
    p_serve.add_argument("--token", default="", help="Shared Bearer token (defaults to LARK_GATEWAY_TOKEN).")
    p_serve.add_argument("--allow-unauthenticated", action="store_true", help="Dev only: disable Bearer auth.")
    p_serve.add_argument("--no-catchup", action="store_true", help="Disable periodic/reconnect catchup polling.")
    p_serve.add_argument("--log-level", default="info")
    p_serve.set_defaults(func=cmd_serve)

    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
