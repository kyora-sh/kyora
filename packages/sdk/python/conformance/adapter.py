from __future__ import annotations

import argparse
import asyncio
import base64
import inspect
import json
import re
import signal
import sys
import time
from collections.abc import AsyncIterator, Iterator
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import fields, is_dataclass
from operator import attrgetter
from typing import Any

import httpx
from pydantic import BaseModel, ValidationError

from kyora import (
    COVERAGE,
    DEFAULT_TIMEOUTS,
    AsyncKyora,
    ByteOffsets,
    ByteStream,
    ExecDetachedError,
    FileInput,
    Kyora,
    KyoraError,
    Retry,
    SyncByteStream,
)
from kyora._errors import ArgumentError, ArgumentTypeError
from kyora._http import merge_headers
from kyora.models import Sandbox


class CallbackError(Exception):
    pass


def camel(name: str) -> str:
    return re.sub(r"_(\w)", lambda match: match[1].upper(), name)


def snake(name: str) -> str:
    return re.sub(r"[A-Z]", lambda match: "_" + match[0].lower(), name)


# coverage names one helper per operation. these share operations with other helpers.
METHODS = {entry["method"] for entry in COVERAGE.values() if "method" in entry} | {
    "call",
    "sandboxes.iterate",
    "sandboxes.stats",
    "sandboxes.wait_until_running",
    "snapshots.iterate",
    "snapshots.restore",
    "files.upload",
    "files.download_tar",
    "files.read",
    "storage.objects.iterate",
    "storage.objects.get_stream",
}


def describe(client: AsyncKyora | Kyora) -> dict:
    transport = client.aio.transport if isinstance(client, Kyora) else client.transport
    retry = transport.retry
    return {
        "methods": sorted(camel(name) for name in METHODS if callable(attrgetter(name)(client))),
        "defaults": {
            "baseUrl": transport.base_url,
            "timeoutMs": round(transport.timeout * 1000),
            "timeouts": {
                camel(name) + "Ms": None if value is None else round(value * 1000)
                for name, value in DEFAULT_TIMEOUTS.items()
            },
            "retry": {
                "maxAttempts": retry.max_attempts,
                "baseDelayMs": round(retry.base_delay * 1000),
                "maxDelayMs": round(retry.max_delay * 1000),
                "maxRetryAfterMs": round(retry.max_retry_after * 1000),
            },
        },
    }


def encode(value: Any) -> Any:
    if isinstance(value, bytes):
        return {"base64": base64.b64encode(value).decode("ascii")}
    if isinstance(value, BaseModel):
        return value.model_dump(mode="json", by_alias=True, exclude_unset=True)
    if is_dataclass(value):
        return {camel(field.name): getattr(value, field.name) for field in fields(value)}
    raise TypeError(f"unexpected result type: {type(value)}")


async def chunks(values: list[str]) -> AsyncIterator[bytes]:
    for value in values:
        yield base64.b64decode(value)


def binary(value: Any) -> Any:
    if isinstance(value, dict):
        if value.keys() == {"fill", "size"}:
            return bytes([value["fill"]]) * value["size"]
        if value.keys() == {"base64"}:
            return base64.b64decode(value["base64"])
        if value.keys() == {"chunks"}:
            return chunks(value["chunks"])
    return value


def options(values: dict) -> dict:
    result = {}
    for key, value in values.items():
        if key == "retry" and value is not False:
            value = Retry(**options(value))
        elif key == "deadlineMs":
            key, value = "deadline", time.time() + value / 1000
        elif key.endswith("Ms"):
            key, value = key[:-2], value / 1000
        elif key == "cancelOnAbort":
            key = "cancel_on_cancel"
        elif key == "from":
            key, value = "from_", ByteOffsets(**value)
        result[snake(key)] = value
    return result


def arguments(method: str, args: dict, opts: dict, events: list, fail_output: bool, output_delay: float = 0) -> dict:
    params = {snake(key): value for key, value in args.items()}
    params.update(options(opts))
    if method == "call":
        raw = params.pop("input")
        if "headers" in raw:
            params["headers"] = merge_headers(params.get("headers"), raw.pop("headers"))
        if "body" in raw:
            raw["body"] = binary(raw["body"])
        params.update({snake(key): value for key, value in raw.items()})
    elif method == "domains.create":
        params.update(params.pop("target"))
    elif method == "files.upload":
        files = args["files"]
        if isinstance(files, list):
            params["files"] = [FileInput(**{**file, "data": binary(file["data"])}) for file in files]
        else:
            params["files"] = {path: binary(data) for path, data in files.items()}
    elif method == "files.uploadTar":
        params["archive"] = binary(args["archive"])
    elif method == "storage.objects.put":
        params["data"] = binary(args["data"])
    elif method == "sandboxes.waitUntilRunning" and isinstance(args["sandbox"], dict):
        params["sandbox"] = Sandbox.model_validate(args["sandbox"])

    if method in ("sandboxes.create", "snapshots.restore"):
        params["on_replayed"] = lambda value: events.append({"type": "replayed", "value": value})
        params["on_queued"] = lambda value: events.append({"type": "queued", "value": value})
    if method in ("sandboxes.waitUntilRunning", "snapshots.create", "snapshots.restore"):
        params["on_progress"] = lambda value: events.append({"type": "progress", "value": value})
    if method in ("exec.run", "exec.attach"):

        def output(stream, data):
            events.append({"type": stream, "data": data})
            if fail_output:
                raise CallbackError("output callback failed")
            return asyncio.sleep(output_delay) if output_delay else None

        params["on_output"] = output
    return params


async def collect(value: Any) -> Any:
    if inspect.isawaitable(value):
        value = await value
    if isinstance(value, httpx.Response):
        try:
            return {"status": value.status_code, "body": await value.aread()}
        finally:
            await value.aclose()
    if isinstance(value, ByteStream):
        async with value:
            return b"".join([chunk async for chunk in value])
    if isinstance(value, SyncByteStream):
        with value:
            return b"".join(value)
    if isinstance(value, AsyncIterator):
        return [item async for item in value]
    if isinstance(value, Iterator):
        return list(value)
    return value


def failure(error: BaseException) -> dict:
    if isinstance(error, KyoraError):
        result = {
            "code": error.code,
            "class": error.class_,
            "status": error.status,
            "retryable": error.retryable,
            "retryAfterMs": None if error.retry_after is None else round(error.retry_after * 1000),
            "operation": error.operation,
            "message": error.message,
        }
        if error.sandbox_id is not None:
            result["sandboxId"] = error.sandbox_id
        if isinstance(error, ExecDetachedError):
            result.update(execId=error.exec_id, key=error.key, offsets=error.offsets)
        return result
    if isinstance(error, asyncio.CancelledError):
        code = "cancelled"
    elif isinstance(error, CallbackError):
        code = "callback_error"
    elif isinstance(error, (ArgumentError, ArgumentTypeError, ValidationError)):
        code = "caller_error"
    else:
        raise error
    return {
        "code": code,
        "class": "invalid",
        "status": 0,
        "retryable": False,
        "retryAfterMs": None,
        "operation": None,
        "message": str(error) or type(error).__name__,
    }


@asynccontextmanager
async def cancellation(delay: int | None, sync: bool):
    if delay is None:
        yield
    elif sync:
        # interrupt the blocking call on the main thread, as Ctrl-C does.
        def interrupt(*_):
            raise asyncio.CancelledError

        previous = signal.signal(signal.SIGALRM, interrupt)
        try:
            signal.setitimer(signal.ITIMER_REAL, max(1, delay) / 1000)
            yield
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, previous)
    else:
        task = asyncio.current_task()
        if delay == 0:
            task.cancel()
            yield
        else:
            handle = asyncio.get_running_loop().call_later(delay / 1000, task.cancel)
            try:
                yield
            finally:
                handle.cancel()


async def respond(request: dict, sync: bool) -> dict:
    if request["op"] == "shutdown":
        return {"ok": True}
    reply = {"events": []}
    try:
        async with AsyncExitStack() as stack:
            config = {"token": "describe"} if request["op"] == "describe" else options(request.get("client", {}))
            if sync:
                client = stack.enter_context(Kyora(**config))
            else:
                client = await stack.enter_async_context(AsyncKyora(**config))
            if request["op"] == "describe":
                return describe(client)
            if request.get("inspect"):
                reply["inspection"] = repr(client)
            method = request["method"]
            if snake(method) not in METHODS:
                raise RuntimeError(f"unknown method {method}")
            invoke = attrgetter(snake(method))(client)
            opts = request["options"]
            delay = opts.pop("cancelAfterMs", None)
            fail, hold = request.get("failOutput", False), request.get("outputDelayMs", 0) / 1000
            params = arguments(method, request["args"], opts, reply["events"], fail, hold)
            try:
                inspect.signature(invoke).bind(**params)
            except TypeError as error:
                raise RuntimeError(f"invalid arguments for {method}") from error
            async with cancellation(delay, sync):
                try:
                    reply["result"] = await collect(invoke(**params))
                except ValidationError as error:
                    reply["error"] = failure(error)
    except (KyoraError, ArgumentError, ArgumentTypeError, CallbackError, asyncio.CancelledError) as error:
        reply["error"] = failure(error)
    return reply


async def main(sync: bool) -> None:
    for line in sys.stdin.buffer:
        request = json.loads(line)
        reply = await asyncio.create_task(respond(request, sync))
        print(json.dumps(reply, default=encode, allow_nan=False), flush=True)
        if request["op"] == "shutdown":
            break


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--sync", action="store_true")
    asyncio.run(main(parser.parse_args().sync))
