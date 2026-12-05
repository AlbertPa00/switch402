# switch406 (Python SDK)

Zero-dependency Python client & AI-bot paywall helper for **Switch406** (`https://switch406.com`).

## Install

```bash
pip install switch406
```

## Quick Start (Buyer & Outbound x402 Proxy)

```python
from switch406 import Switch406

client = Switch406(api_key="ag_sub_...")
arb = client.arb_scan(query="fed", fast=True)
token = client.alpha_scan("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", chain="base")
verdict = client.token_verdict("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", chain="base")
batch = client.batch([{"skill": "token.verdict", "input": {"address": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "chain": "base"}}])
ext = client.proxy_x402("https://api.example.com/paid", max_price_usd=0.05)
```

## Monetize FastAPI / Python Routes

```python
from switch406 import fastapi_paywall

@fastapi_paywall(handle="alice", skill="research", price_usd=0.02)
async def research_handler(request):
    ...
```
