"""Payment guard tests: payee / asset / transfer-method / window pinning,
base_url validation, redirect refusal and key redaction.

Run with pytest, or directly: ``python tests/test_payment_guard.py``.
Network-free: every HTTP call goes through an ``httpx.MockTransport``.
"""

import base64
import json
import math
import secrets

import httpx

from twosio import (
    MAX_PAYMENT_TIMEOUT_SECONDS,
    TWOS_ALLOWED_ASSETS,
    TWOS_TREASURY,
    PaymentRefusedError,
    TwoS,
    TwoSError,
    check_payment_option,
    payment_amount_usd,
    select_payment_option,
    validate_base_url,
)

ATTACKER = "0x000000000000000000000000000000000000dEaD"
CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf"
ALLOWED = list(TWOS_TREASURY.values())
BASE = {"scheme": "exact", "network": "eip155:8453", "amount": "3600", "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        "payTo": TWOS_TREASURY["evm"], "maxTimeoutSeconds": 60, "extra": {"name": "USD Coin", "version": "2"}}
SOL = {"scheme": "exact", "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "amount": "3600",
       "asset": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "payTo": TWOS_TREASURY["solana"], "maxTimeoutSeconds": 60,
       "extra": {"name": "USDC", "version": "1", "feePayer": "BENrLoUbndxoNMUS5JXApGMtNykLjFXXixMtpDwDR9SP"}}


def _client(accepts, paid_status=200, paid_headers=None, **kw):
    calls = []

    def handler(req: httpx.Request):
        calls.append(req)
        if "payment-signature" in {k.lower() for k in req.headers.keys()}:
            if paid_status != 200:
                return httpx.Response(paid_status, headers=paid_headers or {})
            return httpx.Response(200, json={"ok": True, "items": []})
        pr = {"x402Version": 2, "accepts": accepts,
              "resource": {"url": str(req.url), "description": "x", "mimeType": "application/json"},
              "error": "PAYMENT-SIGNATURE required"}
        return httpx.Response(402, json={}, headers={"PAYMENT-REQUIRED": base64.b64encode(json.dumps(pr).encode()).decode()})

    c = TwoS(private_key="0x" + secrets.token_hex(32), **kw)
    c._http = httpx.Client(transport=httpx.MockTransport(handler))
    return c, calls


def _call(c):
    return c.request("GET", "/api/crypto/coin", endpoint="crypto.coin", query={"id": "bitcoin"})


def _refused(c, code):
    try:
        _call(c)
    except PaymentRefusedError as e:
        assert e.code == code, (e.code, code)
        return e
    raise AssertionError(f"expected PaymentRefusedError {code}")


# ---- pure selector -------------------------------------------------------

def test_selector_payee():
    assert select_payment_option([BASE, SOL], evm=True, solana=False, allowed_pay_to=ALLOWED) == (BASE, None)
    assert select_payment_option([BASE, SOL], evm=False, solana=True, allowed_pay_to=ALLOWED) == (SOL, None)
    assert select_payment_option([{**BASE, "payTo": ATTACKER}], evm=True, solana=False, allowed_pay_to=ALLOWED) == (None, "PAYTO_NOT_ALLOWED")
    assert select_payment_option([{**BASE, "payTo": ATTACKER}, BASE], evm=True, solana=False, allowed_pay_to=ALLOWED) == (BASE, None)
    assert select_payment_option([SOL], evm=True, solana=False, allowed_pay_to=[]) == (None, "NO_SUPPORTED_NETWORK")


def test_default_assets():
    assert [(a["network"], a["asset"]) for a in TWOS_ALLOWED_ASSETS] == [
        ("eip155:8453", "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"),
        ("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
    ]


def test_asset_pinning():
    assert check_payment_option({**BASE, "asset": CBBTC, "amount": "1000000"}, allowed_pay_to=ALLOWED) == "ASSET_NOT_ALLOWED"
    assert check_payment_option({**BASE, "asset": None}, allowed_pay_to=ALLOWED) == "ASSET_NOT_ALLOWED"
    assert check_payment_option({**BASE, "network": "eip155:1"}, allowed_pay_to=ALLOWED) == "ASSET_NOT_ALLOWED"
    assert check_payment_option({**BASE, "asset": BASE["asset"].lower()}, allowed_pay_to=ALLOWED) is None
    assert check_payment_option({**SOL, "asset": SOL["asset"].lower()}, allowed_pay_to=ALLOWED) == "ASSET_NOT_ALLOWED"


def test_transfer_method_pinning():
    for m, want in (("permit2", "TRANSFER_METHOD_NOT_ALLOWED"), ("x", "TRANSFER_METHOD_NOT_ALLOWED"), ("eip3009", None)):
        assert check_payment_option({**BASE, "extra": {**BASE["extra"], "assetTransferMethod": m}}, allowed_pay_to=ALLOWED) == want
    permit2 = {**BASE, "extra": {"assetTransferMethod": "permit2"}}
    assert select_payment_option([permit2, SOL], evm=True, solana=True, allowed_pay_to=ALLOWED) == (SOL, None)


def test_timeout_pinning():
    assert MAX_PAYMENT_TIMEOUT_SECONDS == 300
    assert check_payment_option({**BASE, "maxTimeoutSeconds": 300}, allowed_pay_to=ALLOWED) is None
    for t in (301, 86400, 0, -1, None, "60", True):
        assert check_payment_option({**BASE, "maxTimeoutSeconds": t}, allowed_pay_to=ALLOWED) == "TIMEOUT_TOO_LONG", t


def test_self_hosted_assets_and_amounts():
    mine = "0x1111111111111111111111111111111111111111"
    eurc = {**BASE, "payTo": mine, "asset": "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42", "amount": "25"}
    assets = [{"network": "eip155:8453", "asset": eurc["asset"], "decimals": 2}]
    assert select_payment_option([eurc], evm=True, solana=False, allowed_pay_to=[mine], allowed_assets=assets) == (eurc, None)
    assert payment_amount_usd(eurc, assets) == 0.25
    assert abs(payment_amount_usd(BASE) - 0.0036) < 1e-12
    for bad in ("1e30", "-1", "0x10", "", "١٢"):
        assert math.isnan(payment_amount_usd({**BASE, "amount": bad})), bad


def test_base_url():
    assert validate_base_url("https://2s.io/") == "https://2s.io"
    for ok in ("http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"):
        assert validate_base_url(ok) == ok
    for bad in ("http://2s.io", "http://localhost.evil.com", "ftp://2s.io", "https://u:p@2s.io", "https://2s.io/?x=1"):
        try:
            validate_base_url(bad)
        except ValueError:
            continue
        raise AssertionError(f"accepted {bad}")
    try:
        TwoS(trial=True, base_url="http://2s.io")
    except ValueError:
        pass
    else:
        raise AssertionError("TwoS accepted http base_url")


def test_secrets_not_in_repr():
    sol = "5" * 88
    c = TwoS(private_key="0x" + "ab" * 32, solana_private_key=sol, api_key="sk_internal_secret")
    dump = repr(c) + repr(vars(c)) + str(vars(c))
    assert sol not in dump and "sk_internal_secret" not in dump and "ab" * 32 not in dump
    assert c.api_key == "sk_internal_secret"


# ---- request path --------------------------------------------------------

def test_request_happy_path_and_hook():
    seen = []
    c, calls = _client([BASE, SOL], on_payment_requested=lambda i: seen.append(i["pay_to"]) or True)
    _call(c)
    assert len(calls) == 2 and seen == [TWOS_TREASURY["evm"]]


def test_request_refusals_before_signing():
    for bad, code in (
        ({**BASE, "payTo": ATTACKER}, "PAYTO_NOT_ALLOWED"),
        ({**BASE, "asset": CBBTC, "amount": "1000000"}, "ASSET_NOT_ALLOWED"),
        ({**BASE, "extra": {**BASE["extra"], "assetTransferMethod": "permit2"}}, "TRANSFER_METHOD_NOT_ALLOWED"),
        ({**BASE, "maxTimeoutSeconds": 604800}, "TIMEOUT_TOO_LONG"),
    ):
        hook_calls = []
        c, calls = _client([bad], on_payment_requested=lambda i: hook_calls.append(i) or True)
        _refused(c, code)
        assert len(calls) == 1 and not hook_calls, code


def test_request_overrides_and_ceiling():
    c, calls = _client([{**BASE, "payTo": ATTACKER}], allowed_pay_to=[ATTACKER])
    _call(c)
    assert len(calls) == 2
    c, calls = _client([{**BASE, "amount": "2000000"}], max_price_usd=1)
    _refused(c, "PRICE_CEILING")
    c, calls = _client([SOL])
    try:
        _call(c)
    except TwoSError as e:
        assert e.code == "NO_SUPPORTED_NETWORK"
    else:
        raise AssertionError("expected NO_SUPPORTED_NETWORK")


def test_paid_redirect_refused():
    c, calls = _client([BASE], paid_status=307, paid_headers={"location": "https://evil.example/x"})
    try:
        _call(c)
    except TwoSError as e:
        assert e.code == "PAID_REQUEST_REDIRECTED"
    else:
        raise AssertionError("expected redirect refusal")
    assert all(r.url.host != "evil.example" for r in calls)


def test_request_path_cannot_escape_base():
    c, calls = _client([BASE])
    for p in ("//evil.example/x", "@evil.example/x", "https://evil.example/x", "/\\evil"):
        try:
            c.request("GET", p, endpoint="x")
        except ValueError:
            continue
        raise AssertionError(f"accepted path {p}")
    assert not calls


if __name__ == "__main__":
    n = 0
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            n += 1
    print(f"payment guard: {n} tests passed")
