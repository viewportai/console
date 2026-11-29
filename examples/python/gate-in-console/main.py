"""A Python agent's refund waits for a person in Viewport Console, then runs.

The example does what you would do by hand: start Console, register the gate as a HITL source, run the Python app
with the one setting Console printed (VIEWPORT_HITL_CONSOLE_URL), and answer in Console. Here the answer goes
through Console's HTTP API with a signed-in session, which is what the web UI's Approve button sends. No API keys,
loopback only.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import socket
import subprocess
import tempfile
import urllib.request
from pathlib import Path
from typing import Any

import uvicorn
from viewportai import hitl

HERE = Path(__file__).parent
CLI = HERE.parents[2] / "packages" / "console" / "dist" / "cli" / "bin.js"
home = Path(tempfile.mkdtemp(prefix="vpc-example-", dir=Path.home()))  # Console refuses a home in the temp dir
# VIEWPORT_CONSOLE_HOME, not --home, so a daemon started from this environment would hide it from its agents. Only the
# default home is hidden by every daemon, so here the CLI's own token can only read: the example signs in with the
# link `serve` prints to its terminal, which is never written to disk, and acts through that session.
env = {**os.environ, "VIEWPORT_CONSOLE_HOME": str(home)}


def http(method: str, url: str, body: object = None, headers: dict[str, str] | None = None) -> Any:  # noqa: ANN401
    data = None if body is None else json.dumps(body).encode()
    headers = {"content-type": "application/json", **(headers or {})}
    with urllib.request.urlopen(urllib.request.Request(url, data, headers, method=method), timeout=10) as response:
        return json.loads(response.read() or b"{}")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


async def approve_in_console(base: str, auth: dict[str, str]) -> None:
    """What a person does in the web UI, signed in: open the pending approval and approve it."""
    # region answer
    items: list[dict[str, Any]] = []
    deadline = asyncio.get_running_loop().time() + 20  # never hang `make examples`
    while not items:
        if asyncio.get_running_loop().time() > deadline:
            raise TimeoutError("No pending approval reached Console's inbox within 20 s")
        items = (await asyncio.to_thread(http, "GET", f"{base}/api/v1/inbox?status=pending", None, auth))["items"]
        await asyncio.sleep(0.1)
    item = items[0]
    print(item["action"]["tool_name"], item["action"]["args"], item["reason"]["text"])
    answer = {"answer": "approve", "digest": item["digest"]}  # the digest of exactly what was shown
    await asyncio.to_thread(http, "POST", f"{base}/api/v1/inbox/{item['key']}/answer", answer, auth)
    # endregion
    verified = await asyncio.to_thread(http, "GET", f"{base}/api/v1/sources/console/verify", None, auth)
    print("Console receipts verified:", verified["ok"], verified["count"])
    assert verified["ok"]


def start_console() -> tuple[subprocess.Popen[str], str, str]:
    """`viewport-console serve` on a free port; returns the process, the URL it prints first and its sign-in link."""
    serve = ["serve", "--port", "0", "--no-pair", "--no-open"]
    command = ["node", "--no-warnings", str(CLI), *serve]
    server = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=env)
    assert server.stdout is not None
    first = server.stdout.readline()  # "Viewport Console  http://127.0.0.1:<port>"
    if not first.startswith("Viewport Console"):
        server.kill()
        raise RuntimeError("Console did not start (run `make build` first)")
    line = server.stdout.readline()
    while line and not line.startswith("Sign in: "):
        line = server.stdout.readline()
    if not line:
        server.kill()
        raise RuntimeError("Console printed no sign-in link")
    return server, first.split()[-1], line.split()[-1]


async def main() -> None:
    server: subprocess.Popen[str] | None = None
    try:
        server, base, sign_in = start_console()
        gate_port = free_port()

        # region source
        # Sign in with the link `serve` printed ("Sign in: http://127.0.0.1:<port>/login#t=..."), as the browser does.
        login = http("POST", f"{base}/api/v1/login", {"token": sign_in.split("#t=")[1]}, {"origin": base})
        auth = {"authorization": f"Bearer {login['session']}", "origin": base}
        # Register the gate, as Settings > Sources does; Console answers at the gate's /hitl/console.
        reply_url = f"http://127.0.0.1:{gate_port}/hitl/console"
        source = {"kind": "hitl", "name": "refunds", "reply_url": reply_url}
        console_url = http("POST", f"{base}/api/v1/sources", source, auth)["console_url"]  # VIEWPORT_HITL_CONSOLE_URL
        # endregion

        # region gate
        gate = hitl.Gate(HERE / "policies" / "refunds.yaml", channels=[hitl.console(url=console_url)])

        @gate
        async def issue_refund(order_id: str, amount: float) -> str:
            return f"Refunded ${amount:g} on {order_id}"

        # Console's signed answers arrive at gate.webhooks(), an ASGI app: mount it in your app under /hitl.
        app = gate.webhooks(base_path="/hitl")
        webhooks = uvicorn.Server(uvicorn.Config(app, port=gate_port, log_level="warning"))
        # endregion
        serving = asyncio.create_task(webhooks.serve())
        while not webhooks.started:
            await asyncio.sleep(0.05)

        # region run
        print(await issue_refund("A-1001", 20))  # the policy allows it: runs now
        large = asyncio.create_task(issue_refund("A-1002", 900))  # waits for a person in Console
        await approve_in_console(base, auth)
        print(await asyncio.wait_for(large, timeout=15))  # Console's signed review arrived: it runs
        # endregion

        webhooks.should_exit = True
        await serving
    finally:
        if server is not None:
            server.terminate()
            server.wait(timeout=10)
        shutil.rmtree(home, ignore_errors=True)  # always, even when Console failed to start
    print("gate-in-console: ok")


asyncio.run(main())
