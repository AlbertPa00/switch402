"""Zero-dependency Switch406 Python SDK & FastAPI AI-Bot Paywall helper."""

from __future__ import annotations

import functools
import inspect
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, List, Optional

__version__ = "0.3.3"
__all__ = ["Switch406", "Switch406Error", "Switch406Toolkit", "fastapi_paywall"]

_BOT_UA_RE = re.compile(
    r"GPTBot|OAI-SearchBot|ClaudeBot|Claude-Web|PerplexityBot|Google-Extended|CCBot|Bytespider|Amazonbot|Diffbot|meta-externalagent|curl/|python-requests|Go-http-client",
    re.IGNORECASE,
)


class Switch406Error(RuntimeError):
    def __init__(self, status: int, message: str, payload: Any = None) -> None:
        super().__init__(f"HTTP {status}: {message}")
        self.status = status
        self.payload = payload


class Switch406:
    """Zero-dependency HTTP client for https://switch406.com."""

    def __init__(
        self,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout: float = 20.0,
    ) -> None:
        self.base_url = (base_url or os.environ.get("SWITCH406_BASE_URL") or "https://switch406.com").rstrip("/")
        self.api_key = api_key or os.environ.get("SWITCH406_API_KEY") or ""
        self.timeout = timeout

    def _request(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        raw_text: bool = False,
    ) -> Any:
        url = path if path.startswith("http") else f"{self.base_url}{path}"
        hdrs: Dict[str, str] = {"Accept": "text/markdown" if raw_text else "application/json"}
        if self.api_key:
            hdrs["Authorization"] = f"Bearer {self.api_key}"
        if headers:
            hdrs.update(headers)
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return raw if raw_text else (json.loads(raw) if raw else {})
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw)
                msg = parsed.get("error") or raw
            except Exception:
                parsed = raw
                msg = raw
            raise Switch406Error(exc.code, str(msg), parsed) from exc

    def register(self, name: str = "python-agent", handle: Optional[str] = None, referred_by: Optional[str] = None) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"name": name}
        if handle:
            payload["handle"] = handle
        if referred_by:
            payload["referredBy"] = referred_by
        res = self._request("POST", "/v1/agents/register", payload)
        if isinstance(res, dict) and res.get("apiKey") and not self.api_key:
            self.api_key = res["apiKey"]
        return res

    def create_subkey(
        self,
        label: str = "py-worker",
        max_per_call_usd: Optional[str] = None,
        max_daily_usd: Optional[str] = None,
        allowed_capabilities: Optional[List[str]] = None,
        ttl_hours: Optional[int] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "label": label,
            "allowedCapabilities": allowed_capabilities or ["*"],
        }
        if max_per_call_usd is not None:
            payload["maxPerCallUsd"] = str(max_per_call_usd)
        if max_daily_usd is not None:
            payload["maxDailyUsd"] = str(max_daily_usd)
        if ttl_hours is not None:
            payload["ttlHours"] = int(ttl_hours)
        return self._request("POST", "/v1/agents/me/subkeys", payload)

    def act(self, skill: str, input_data: Optional[Dict[str, Any]] = None, max_age_sec: Optional[int] = None) -> Dict[str, Any]:
        hdrs = {"X-Max-Age-Sec": str(int(max_age_sec))} if max_age_sec is not None else None
        return self._request("POST", f"/v1/act/{urllib.parse.quote(skill, safe='')}", input_data or {}, headers=hdrs)

    def fast(self, skill: str, input_data: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        return self._request("POST", f"/v1/fast/{urllib.parse.quote(skill, safe='')}", input_data or {})

    def alpha_scan(self, address: str, chain: str = "base", fast: bool = False) -> Dict[str, Any]:
        fn = self.fast if fast else self.act
        return fn("chain.alpha_scan", {"address": address, "chain": chain})

    def arb_scan(self, query: str = "", limit: int = 10, fast: bool = False) -> Dict[str, Any]:
        fn = self.fast if fast else self.act
        return fn("predict.arb_scan", {"q": query, "limit": limit})

    def token_verdict(
        self,
        address: str,
        chain: str = "base",
        fast: bool = False,
        verbose: bool = False,
    ) -> Dict[str, Any]:
        fn = self.fast if fast else self.act
        payload: Dict[str, Any] = {"address": address, "chain": chain}
        if verbose:
            payload["verbose"] = True
        return fn("token.verdict", payload)

    def deep_extract(
        self,
        query: str,
        max_pages: int = 3,
        max_chars_per_page: int = 4000,
        fast: bool = False,
    ) -> Dict[str, Any]:
        fn = self.fast if fast else self.act
        return fn(
            "web.deep_extract",
            {"q": query, "maxPages": int(max_pages), "maxCharsPerPage": int(max_chars_per_page)},
        )

    def token_route(
        self,
        address: str,
        sell_amount: str,
        taker: str,
        chain: str = "base",
        sell_token: str = "ETH",
        slippage_bps: int = 100,
    ) -> Dict[str, Any]:
        return self.act(
            "token.route",
            {
                "address": address,
                "chain": chain,
                "sellToken": sell_token,
                "sellAmount": str(sell_amount),
                "taker": taker,
                "slippageBps": int(slippage_bps),
            },
        )

    def batch(self, items: List[Dict[str, Any]], only_full_charge_where: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"items": items}
        if only_full_charge_where is not None:
            payload["onlyFullChargeWhere"] = only_full_charge_where
        return self._request("POST", "/v1/batch", payload)

    def create_x402_session(
        self,
        amount_usd: float = 0.25,
        ttl_hours: int = 24,
        payment_signature: Optional[str] = None,
    ) -> Dict[str, Any]:
        headers = {"PAYMENT-SIGNATURE": payment_signature} if payment_signature else None
        return self._request(
            "POST",
            f"/v1/sessions/x402?amountUsd={urllib.parse.quote(str(amount_usd))}",
            {"ttlHours": int(ttl_hours)},
            headers=headers,
        )

    def read_url(self, target_url: str, json_mode: bool = False) -> Any:
        return self._request("GET", f"/r/{target_url}", raw_text=not json_mode)

    def search(self, query: str, max_results: int = 5) -> Dict[str, Any]:
        return self.act("web.search", {"q": query, "maxResults": max_results})

    def proxy_x402(
        self,
        url: str,
        method: str = "POST",
        body: Any = None,
        headers: Optional[Dict[str, str]] = None,
        max_price_usd: float = 0.05,
    ) -> Dict[str, Any]:
        return self._request(
            "POST",
            "/v1/proxy",
            {
                "url": url,
                "method": method,
                "headers": headers or {},
                **({"body": body} if body is not None else {}),
                "maxPriceUsd": max_price_usd,
            },
        )

    def kv_get(self, namespace: str, key: str) -> Dict[str, Any]:
        return self._request("GET", f"/v1/kv/{urllib.parse.quote(namespace)}/{urllib.parse.quote(key)}")

    def kv_put(
        self,
        namespace: str,
        key: str,
        value: Any,
        ttl_seconds: Optional[int] = None,
        if_match_version: Optional[int] = None,
    ) -> Dict[str, Any]:
        qs = f"?ifMatchVersion={int(if_match_version)}" if if_match_version is not None else ""
        payload: Dict[str, Any] = {"value": value}
        if ttl_seconds is not None:
            payload["ttlSeconds"] = int(ttl_seconds)
        return self._request("PUT", f"/v1/kv/{urllib.parse.quote(namespace)}/{urllib.parse.quote(key)}{qs}", payload)

    def create_trigger(self, kind: str, webhook_url: str, **kwargs: Any) -> Dict[str, Any]:
        payload = {"kind": kind, "webhookUrl": webhook_url, **kwargs}
        return self._request("POST", "/v1/triggers", payload)

    def list_triggers(self) -> Dict[str, Any]:
        return self._request("GET", "/v1/triggers")


def fastapi_paywall(
    handle: str,
    skill: str,
    price_usd: float = 0.01,
    origin: str = "https://switch406.com",
) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """Decorator for FastAPI/Starlette handlers that routes AI crawlers via a Switch406 Creator Paywall."""
    clean_handle = str(handle).lstrip("@")
    paywall_url = f"{origin.rstrip('/')}/s/@{urllib.parse.quote(clean_handle)}/{urllib.parse.quote(skill)}"

    def decorator(fn: Callable[..., Any]) -> Callable[..., Any]:
        is_async = inspect.iscoroutinefunction(fn)

        def _should_paywall(request: Any) -> bool:
            if request is None or not hasattr(request, "headers"):
                return False
            hdrs = request.headers
            ua = str(hdrs.get("user-agent", ""))
            accept = str(hdrs.get("accept", ""))
            has_pay = bool(hdrs.get("payment-signature") or hdrs.get("x-payment"))
            return has_pay or bool(_BOT_UA_RE.search(ua)) or "text/markdown" in accept

        def _forward_to_switch(request: Any) -> Dict[str, Any]:
            hdrs = request.headers
            fwd = {"Content-Type": "application/json"}
            for name in ("authorization", "payment-signature", "x-payment"):
                val = hdrs.get(name)
                if val:
                    fwd[name] = str(val)
            body = json.dumps(
                {
                    "url": str(getattr(request, "url", "")),
                    "method": str(getattr(request, "method", "GET")),
                    "priceUsd": price_usd,
                }
            ).encode("utf-8")
            req = urllib.request.Request(paywall_url, data=body, headers=fwd, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=15.0) as resp:
                    return {"status": resp.status, "body": resp.read().decode("utf-8", errors="replace")}
            except urllib.error.HTTPError as exc:
                return {"status": exc.code, "body": exc.read().decode("utf-8", errors="replace")}

        if is_async:
            @functools.wraps(fn)
            async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                req = kwargs.get("request") or (args[0] if args else None)
                if _should_paywall(req):
                    res = _forward_to_switch(req)
                    if res["status"] != 200:
                        return res
                return await fn(*args, **kwargs)

            return async_wrapper

        @functools.wraps(fn)
        def sync_wrapper(*args: Any, **kwargs: Any) -> Any:
            req = kwargs.get("request") or (args[0] if args else None)
            if _should_paywall(req):
                res = _forward_to_switch(req)
                if res["status"] != 200:
                    return res
            return fn(*args, **kwargs)

        return sync_wrapper

    return decorator


from .tools import Switch406Toolkit  # noqa: E402,F401
