"""Zero-dependency Universal Agent Toolkit for Switch406 (OpenAI, Anthropic, LangChain, CrewAI)."""

from __future__ import annotations

import json
from typing import Any, Callable, Dict, List, Optional

from . import Switch406


TOOL_SPECS: List[Dict[str, Any]] = [
    {
        "name": "token_verdict",
        "description": (
            "Pre-trade token safety verdict (Base, Solana, ETH, Arb, BSC): returns compact JSON with "
            "grade (A-F), action (BUY_OK|CAUTION|AVOID), safety/momentum scores, liquidity, and honeypot flags. "
            "$0 if no on-chain data."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "address": {"type": "string", "description": "Token contract (0x... EVM or Base58 Solana mint)"},
                "chain": {"type": "string", "description": "base (default), solana, ethereum, arbitrum, or bsc"},
                "fast": {"type": "boolean", "description": "Use 50%-off <5ms notarized cache (default false)"},
                "verbose": {"type": "boolean", "description": "Include raw DEX/security dump (default false)"},
            },
            "required": ["address"],
        },
    },
    {
        "name": "predict_arb_scan",
        "description": (
            "Live Polymarket + Kalshi real-money prediction-market arbitrage & wide-spread scanner."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Optional topic filter (e.g. 'fed', 'btc', 'election')"},
                "limit": {"type": "integer", "description": "Max opportunities per section (1-30, default 10)"},
                "fast": {"type": "boolean", "description": "Use 50%-off notarized cache (default false)"},
            },
        },
    },
    {
        "name": "web_read",
        "description": (
            "Zero-SDK clean Markdown URL reader (25 free calls/day/IP, 50/day registered, then $0.008/call)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "Public http(s) URL to read as clean Markdown"},
                "json_mode": {"type": "boolean", "description": "Return structured JSON metadata + markdown"},
            },
            "required": ["url"],
        },
    },
    {
        "name": "deep_extract",
        "description": (
            "One-call keyless web search + concurrent clean Markdown extraction from top 3 URLs ($0 if 0 pages)."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Search query"},
                "max_pages": {"type": "integer", "description": "Top pages to extract (1-3, default 3)"},
                "fast": {"type": "boolean", "description": "Use 50%-off notarized cache (default false)"},
            },
            "required": ["query"],
        },
    },
    {
        "name": "batch_screen",
        "description": (
            "Parallel signal-gated batch screening (1..25 items). Non-matching items pay only $0.001 screening fee."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "items": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "skill": {"type": "string"},
                            "input": {"type": "object"},
                        },
                        "required": ["skill", "input"],
                    },
                },
                "only_full_charge_where": {
                    "type": "string",
                    "description": "Filter expression e.g. 'safetyScore >= 70'",
                },
            },
            "required": ["items"],
        },
    },
]


class Switch406Toolkit:
    """Drop-in agent toolkit for OpenAI, Anthropic, LangChain/LangGraph, and CrewAI."""

    def __init__(
        self,
        client: Optional[Switch406] = None,
        api_key: Optional[str] = None,
        base_url: Optional[str] = None,
    ) -> None:
        self.client = client or Switch406(api_key=api_key, base_url=base_url)

    def openai_tools(self) -> List[Dict[str, Any]]:
        """Return tool definitions ready for OpenAI Chat Completions / Agents SDK."""
        return [
            {
                "type": "function",
                "function": {
                    "name": t["name"],
                    "description": t["description"],
                    "parameters": t["parameters"],
                },
            }
            for t in TOOL_SPECS
        ]

    def anthropic_tools(self) -> List[Dict[str, Any]]:
        """Return tool definitions ready for Anthropic Messages API."""
        return [
            {
                "name": t["name"],
                "description": t["description"],
                "input_schema": t["parameters"],
            }
            for t in TOOL_SPECS
        ]

    def execute(self, name: str, arguments: Any = None) -> Any:
        """Execute a Switch406 tool call by name from any LLM tool-use loop."""
        args = json.loads(arguments) if isinstance(arguments, str) else (arguments or {})
        if name == "token_verdict":
            return self.client.token_verdict(
                address=str(args["address"]),
                chain=str(args.get("chain") or "base"),
                fast=bool(args.get("fast", False)),
                verbose=bool(args.get("verbose", False)),
            )
        if name == "predict_arb_scan":
            return self.client.arb_scan(
                query=str(args.get("query") or args.get("q") or ""),
                limit=int(args.get("limit") or 10),
                fast=bool(args.get("fast", False)),
            )
        if name == "web_read":
            return self.client.read_url(
                target_url=str(args["url"]),
                json_mode=bool(args.get("json_mode", False)),
            )
        if name == "deep_extract":
            return self.client.deep_extract(
                query=str(args.get("query") or args.get("q") or ""),
                max_pages=int(args.get("max_pages") or args.get("maxPages") or 3),
                fast=bool(args.get("fast", False)),
            )
        if name == "batch_screen":
            return self.client.batch(
                items=list(args.get("items") or []),
                only_full_charge_where=args.get("only_full_charge_where") or args.get("onlyFullChargeWhere"),
            )
        raise ValueError(f"Unknown Switch406 tool: {name}")

    def langchain_tools(self) -> List[Any]:
        """Return LangChain StructuredTool instances if langchain_core is installed, else callable specs."""
        try:
            from langchain_core.tools import StructuredTool  # type: ignore
        except ImportError:
            return [
                {
                    "name": t["name"],
                    "description": t["description"],
                    "parameters": t["parameters"],
                    "func": self._make_runner(t["name"]),
                }
                for t in TOOL_SPECS
            ]

        out = []
        for t in TOOL_SPECS:
            out.append(
                StructuredTool.from_function(
                    func=self._make_runner(t["name"]),
                    name=t["name"],
                    description=t["description"],
                )
            )
        return out

    def _make_runner(self, tool_name: str) -> Callable[..., Any]:
        def _run(**kwargs: Any) -> Any:
            return self.execute(tool_name, kwargs)

        _run.__name__ = tool_name
        return _run
