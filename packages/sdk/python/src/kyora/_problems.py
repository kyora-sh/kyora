"""Turns what the Rust SDK says of a failed call into the errors and words of this package."""

from __future__ import annotations

import json
import time
from collections.abc import Mapping
from typing import Any

from ._engine import Failed
from ._errors import KyoraError, from_response, make_error
from ._exec import _DETACHED_ERRORS, ByteOffsets
from ._http import ErrorBodyTimeout, JsonResponse, read_json, timeout_error
from ._models import QueueTicket, Sandbox, Snapshot


def queue_ticket_id(answer: JsonResponse) -> str | None:
    """a create can also answer 202 with a starting sandbox, but a 202 poll must be a ticket"""
    if answer.status != 202:
        return None
    body = answer.body
    if not isinstance(body, dict) or body.get("status") != "queued":
        if answer.operation == "createSandbox":
            return None
        raise answer.invalid("expected a queue ticket")
    ticket = body.get("ticket")
    if not isinstance(ticket, str) or not ticket.strip():
        raise answer.invalid("missing queue ticket id")
    return ticket


def error(failed: Failed, operation: str, base_url: str) -> KyoraError:
    """the error of a call that is no exec"""
    data = failed.data
    made = _error(data, data.get("reason") or {}, failed.body, operation, base_url)
    made.sandbox_id = data.get("sandboxId")
    return made


def _error(
    data: Mapping[str, Any], reason: Mapping[str, Any], body: bytes | None, operation: str, base_url: str
) -> KyoraError:
    kind, status, asked = reason.get("kind"), data["status"], operation
    operation = data.get("operation") or operation
    after = data.get("retryAfterMs")
    if kind == "refused":
        refusal = from_response(operation, status, (body or b"").decode("utf-8", "replace"), None, time.time())
        refusal.retry_after = None if after is None else after / 1000
        return refusal
    if data["code"] == "cancelled":
        why = "the client has been closed" if kind == "closed" else "it was closed"
        return make_error(f"{operation}: the answer broke off ({why})", code="network_error", operation=operation)
    if data["code"] == "timeout" and kind in ("inLine", "source"):
        # it passed between two requests, so it is the call's own and not that of a request
        return timeout_error("createSandbox" if kind == "inLine" else asked)
    if kind == "unexpected":
        return _unexpected(read_json(operation, status, body or b""))
    if kind == "ended":
        words: str | None = _ended(data["code"], reason, body)
    else:
        words = _words(reason, operation, base_url)
    fields: dict[str, Any] = {
        "code": data["code"],
        "status": status,
        "class_": data["class"],
        "retryable": data["retryable"],
        "retry_after": None if after is None else after / 1000,
        "operation": operation,
    }
    if kind == "refusalTimeout":
        return ErrorBodyTimeout(words or data["message"], **fields)
    if kind in ("noUploadId", "partCount", "partSize", "receipt") and body is not None:
        fields["body"] = json.loads(body)
    return make_error(words or data["message"], **fields)


def _words(reason: Mapping[str, Any], operation: str, base_url: str) -> str | None:
    """a reason in this package's words; None where Rust's own are the same"""
    kind, detail = reason.get("kind"), reason.get("detail")
    if kind == "unreachable":
        words = f"can't reach {base_url} ({detail})"
    elif kind == "brokeOff":
        words = f"the answer broke off ({detail})"
    elif kind == "refusalTimeout":
        words = "error body timed out"
    elif kind == "redirect":
        words = "unexpected redirect, check base_url"
    elif kind == "unreadable":
        words = "the answer is not JSON"
    elif kind == "missing":
        words = f"{reason['name']} is required"
    elif kind == "dots":
        words = f'{reason["name"]} may not have "." or ".." segments'
    elif kind == "archive":
        words = "the archive is truncated" if reason["cut"] else "not a tar archive"
    elif kind == "noUploadId":
        words = "missing upload id"
    elif kind == "partCount":
        words = "invalid part count"
    elif kind == "partSize":
        words = f"kyora {'asked for' if operation == 'createUpload' else 'allows'} {reason['size']}-byte parts"
    elif kind == "tooManyParts":
        words = f"more than {reason['max']} parts of {reason['size']} bytes"
    elif kind == "receipt":
        words = "invalid part receipt"
    else:
        return None
    return f"{operation}: {words}"


def _ended(code: str, last: Mapping[str, Any], body: bytes | None) -> str:
    """a sandbox or snapshot that ended while a call waited for it"""
    if code == "sandbox_ended":
        return f"sandbox {last['id']} is {last['status']}"
    if code == "not_found":
        return f"snapshot {last['id']} was deleted"
    why = json.loads(body or b"{}").get("error")
    return f"snapshot {last['id']} failed: {why or 'no reason given'}"


def _unexpected(answer: JsonResponse) -> KyoraError:
    """an answer that is JSON, but not the sandbox, snapshot or ticket it should be"""
    try:
        if answer.operation in ("createSnapshot", "getSnapshot"):
            answer.load(Snapshot)
        else:
            answer.load(Sandbox if queue_ticket_id(answer) is None else QueueTicket)
    except KyoraError as mismatch:
        return mismatch
    return answer.invalid("the answer has no id")


def exec_error(failed: Failed, sandbox: str, base_url: str, expired: bool) -> KyoraError:
    """The error of an exec, with where its output stopped once the command may be running. `expired`: the
    call's deadline has passed."""
    data, offsets = failed.data, failed.data.get("offsets")
    reason = data.get("reason") or {}
    if reason.get("kind") == "refusalTimeout" and expired:
        reason = {}
    kind = reason.get("kind")
    place, waiting = f"exec in {sandbox}: ", "; the command may still be running"
    if kind == "refusalTimeout":
        # a run tries again after one, except when nothing had started; an attach has no key
        run = data.get("key") is not None
        data = {**data, "operation": "execCommand" if run else "attachExec"}
        offsets = None if run else offsets
    inner = reason["reason"] or {} if kind == "tooLong" else reason
    plain = _error(data, inner, failed.body, "execCommand", base_url)
    message = plain.message
    if kind == "tooLong":
        message += waiting
    elif kind == "exec":
        message = place + ("unknown" if reason["message"] is None else reason["message"])
    elif kind == "neverNamed":
        broke = _broke(reason["break"], base_url)
        message = f"{place}the stream broke ({broke}) and kyora never named the command, so it can't be reattached"
        message += waiting
    elif kind == "notAttached":
        broke, window = _broke(reason["break"], base_url), reason["windowMs"] / 1000
        message = f"{place}lost the stream ({broke}) and could not reattach within {window:g} s{waiting}"
    elif plain._is_timeout and kind != "refusalTimeout":
        message = f"{place}the deadline passed{waiting}"
    fields: dict[str, Any] = {
        "code": plain.code,
        "status": plain.status,
        "class_": plain.class_,
        "retryable": plain.retryable,
        "retry_after": plain.retry_after,
        "operation": plain.operation,
        "body": plain.body,
    }
    if offsets is None:
        return make_error(message, **fields) if kind == "exec" else plain
    return _DETACHED_ERRORS[plain.class_](
        message, exec_id=data.get("execId"), key=data.get("key"), offsets=ByteOffsets(**offsets), **fields
    )


def _broke(broke: Mapping[str, Any], base_url: str) -> str:
    """why a stream broke, in words"""
    kind = broke["kind"]
    if kind == "silent":
        return f"nothing from the sandbox for {broke['idleMs'] / 1000:g} s"
    if kind == "ended":
        return "the stream ended without an exit status"
    if kind == "garbled":
        return "invalid base64 output"
    if kind == "letGo":
        return "the server let go of the stream" if broke["why"] is None else broke["why"]
    if kind == "lost":
        return broke["detail"]
    return _words(broke["reason"] or {}, broke["operation"] or "execCommand", base_url) or broke["message"]
