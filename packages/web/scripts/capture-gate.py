"""A real Viewport HITL gate on Console's channel, for scripts/capture-visuals.mjs.

A refund over $50 asks a person in Console and waits; the card number is declared secret in the policy, so Console
only ever sees it masked. Run by the capture script as `uv run --project examples/python python <this file>
<console_url> <port> <policy>`; it prints "pending" once the approval is in Console, then waits until it is stopped.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import uvicorn
from viewportai import hitl


async def main(console_url: str, port: int, policy: Path) -> None:
    gate = hitl.Gate(policy, channels=[hitl.console(url=console_url)])

    @gate
    async def issue_refund(order_id: str, amount: float, card: str) -> str:
        return f"Refunded ${amount:g} on {order_id}"

    webhooks = uvicorn.Server(uvicorn.Config(gate.webhooks(base_path="/hitl"), port=port, log_level="warning"))
    serving = asyncio.create_task(webhooks.serve())
    while not webhooks.started:
        await asyncio.sleep(0.05)
    await issue_refund("A-2041", 20, card="4242 4242 4242 4242")  # under the limit: runs now
    pending = asyncio.create_task(issue_refund("A-2042", 900, card="4242 4242 4242 4242"))
    print("pending", flush=True)
    try:
        await pending
    finally:
        webhooks.should_exit = True
        await serving


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], int(sys.argv[2]), Path(sys.argv[3])))
