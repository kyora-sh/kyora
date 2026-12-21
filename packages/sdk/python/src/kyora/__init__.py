"""The kyora API for Python: `Kyora` (blocking) and `AsyncKyora`."""

from types import MappingProxyType

from ._client import (
    CREATE_TIMEOUT,
    POLL_TIMEOUT,
    QUEUE_GRACE,
    TRANSFER_TIMEOUT,
    AsyncKyora,
    ByteStream,
    ObjectInfo,
    ObjectPage,
)
from ._coverage import COVERAGE
from ._error_codes import ERROR_CODES, SPEC_VERSION
from ._errors import (
    AuthError,
    ConflictError,
    InvalidRequestError,
    KyoraError,
    LimitError,
    NotFoundError,
    TransientError,
    UnavailableError,
)
from ._exec import (
    ATTACH_TIMEOUT,
    DEFAULT_IDLE,
    DEFAULT_WINDOW,
    START_TIMEOUT,
    ByteOffsets,
    ExecDetachedError,
    ExecResult,
    ExecStream,
    Output,
    Truncated,
)
from ._http import DEFAULT_BASE_URL, STREAM_TIMEOUT, Retry
from ._paging import ListPage
from ._sync import Kyora, SyncByteStream, SyncExecStream
from ._tar import FileInput, TarEntry

DEFAULT_TIMEOUTS = MappingProxyType(
    {
        "create": CREATE_TIMEOUT,
        "queue_grace": QUEUE_GRACE,
        "poll": POLL_TIMEOUT,
        "transfer": TRANSFER_TIMEOUT,
        "stream": STREAM_TIMEOUT,
        "exec_start": START_TIMEOUT,
        "exec_attach": ATTACH_TIMEOUT,
        "exec_idle": DEFAULT_IDLE,
        "reattach_window": DEFAULT_WINDOW,
    }
)
"""Default time limits in seconds, or None for no limit."""

__all__ = [
    "COVERAGE",
    "DEFAULT_BASE_URL",
    "DEFAULT_TIMEOUTS",
    "ERROR_CODES",
    "SPEC_VERSION",
    "AsyncKyora",
    "AuthError",
    "ByteStream",
    "ByteOffsets",
    "ConflictError",
    "ExecDetachedError",
    "ExecResult",
    "ExecStream",
    "FileInput",
    "InvalidRequestError",
    "Kyora",
    "KyoraError",
    "LimitError",
    "ListPage",
    "NotFoundError",
    "ObjectInfo",
    "ObjectPage",
    "Output",
    "Retry",
    "SyncByteStream",
    "SyncExecStream",
    "TarEntry",
    "TransientError",
    "Truncated",
    "UnavailableError",
]
