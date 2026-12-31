import asyncio
import signal

import httpx
import pytest
from fakes import ID, InMemory, SlowClose, domain, error, hang, interrupt, json, late, ndjson, page, released, sandbox

from kyora import Kyora, KyoraError, Retry


@pytest.fixture
def sync(serve):
    made = []

    def make(handler, **options):
        fake = serve(handler)
        options.setdefault("retry", Retry(base_delay=0.001, max_delay=0.005))
        kyora = Kyora(token="kyora_test", base_url=fake.url, **options)
        made.append(kyora)
        return kyora, fake.requests

    yield make
    for kyora in made:
        kyora.close()


def test_calls_block_and_answer_models(sync):
    kyora, requests = sync(lambda r, i: json(200, sandbox("sb_1")))
    assert kyora.sandboxes.get("sb_1").id == "sb_1"
    assert requests[0].headers["authorization"] == "Bearer kyora_test"


def test_idempotency_key_headers_go_out_once_on_creates_and_as_given_elsewhere(sync):
    kyora, requests = sync(lambda r, i: json(201 if r.method == "POST" else 200, sandbox("sb_1")))
    kyora.sandboxes.create({}, headers={"idempotency-KEY": "job-42"})
    kyora.sandboxes.get("sb_1", headers={"IdemPotency-key": "job-43"})
    assert [r.headers.get_list("idempotency-key") for r in requests] == [["job-42"], ["job-43"]]


def test_errors_raise_as_they_are(sync):
    kyora, _ = sync(lambda r, i: error(409, "name_taken"))
    with pytest.raises(KyoraError) as caught:
        kyora.sandboxes.update("sb_1", {"name": "x"})
    assert caught.value.code == "name_taken"


def test_iterate_is_a_plain_iterator(sync):
    pages = {None: {"sandboxes": [sandbox("sb_1")], "next_cursor": "p2"}, "p2": {"sandboxes": [sandbox("sb_2")]}}
    kyora, _ = sync(lambda r, i: json(200, pages[r.url.params.get("cursor")]))
    assert [s.id for s in kyora.sandboxes.iterate()] == ["sb_1", "sb_2"]


def test_exec_runs_and_streams(sync):
    frames = [
        {"type": "started", "id": ID, "resumable": True},
        {"type": "stdout", "data": "hi"},
        {"type": "exit", "code": 0, "signal": None, "durationMs": 1, "timedOut": False},
    ]
    kyora, _ = sync(lambda r, i: ndjson(frames))
    seen = []
    assert kyora.exec.run("sb_1", {"cmd": ["echo"]}, on_output=lambda s, d: seen.append(d)).stdout == b"hi"
    assert seen == [b"hi"]
    with kyora.exec.stream("sb_1", {"cmd": ["echo"]}) as stream:
        assert [(c.stream, c.data) for c in stream] == [("stdout", b"hi")]
    assert stream.result.exit_code == 0


def test_files_go_both_ways(sync):
    import httpx

    from kyora._tar import pack_files

    archive = pack_files({"a.txt": "hello"})

    def handler(r, i):
        if r.method == "PUT":
            return json(200, {"bytes": 1, "entries": 1, "durationMs": 1})
        return httpx.Response(200, content=archive)

    kyora, _ = sync(handler)
    assert kyora.files.upload("sb_1", {"a.txt": "hello"}).entries == 1
    assert kyora.files.read("sb_1", "a.txt") == b"hello"
    assert b"".join(kyora.files.download_tar("sb_1", ["a.txt"])) == archive


def test_a_blocking_call_from_a_callback_is_refused_not_deadlocked(sync):
    kyora, _ = sync(
        lambda r, i: ndjson(
            [
                {"type": "stdout", "data": "x"},
                {"type": "exit", "code": 0, "signal": None, "durationMs": 1, "timedOut": False},
            ]
        )
    )
    with pytest.raises(RuntimeError, match="AsyncKyora"):
        kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=lambda s, d: kyora.me())


def test_a_download_closed_before_reading_frees_its_connection(sync):
    import httpx
    from fakes import Lines

    streams = []

    def handler(r, i):
        stream = Lines(["tar bytes"], hang=True, broken=False)
        streams.append(stream)
        return httpx.Response(200, stream=stream)

    kyora, _ = sync(handler)
    kyora.files.download_tar("sb_1", ["/work"]).close()
    with kyora.files.download_tar("sb_1", ["/work"]) as download:
        assert next(download) == b"tar bytes"
    assert len(streams) == 2 and asyncio.run(released(*streams))


def test_a_token_that_is_refused_leaves_no_thread_behind():
    import threading

    before = threading.active_count()
    with pytest.raises(ValueError):
        Kyora(token="bad token")
    assert threading.active_count() == before


def interrupt_soon():
    """a Ctrl-C, once the main thread waits for the call this runs in"""
    asyncio.get_running_loop().call_later(0.1, interrupt)


@pytest.mark.parametrize("cleanup", [0, 1])
def test_an_interrupted_call_raises_as_soon_as_its_cleanup_has_run(cleanup, monkeypatch):
    import time

    from kyora import _sync

    monkeypatch.setattr(_sync, "SETTLE", 20.0)
    portal = _sync.Portal()
    cleaned = []

    async def call():
        interrupt_soon()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            await asyncio.sleep(cleanup)
            cleaned.append(True)
            raise

    try:
        begun = time.monotonic()
        with pytest.raises(KeyboardInterrupt):
            portal.run(call())
        assert cleaned == [True]
        assert time.monotonic() - begun < _sync.SETTLE / 2
    finally:
        portal.close()


@pytest.mark.parametrize("when", ["before", "after"])
def test_an_interrupt_as_a_call_is_handed_over_ends_it(when, monkeypatch):
    import inspect
    import threading

    from kyora import _sync

    portal = _sync.Portal()
    schedule = portal.loop.call_soon_threadsafe
    started = threading.Event()

    async def wait():
        started.set()
        await asyncio.Event().wait()

    def interrupted(callback, *args, **options):
        monkeypatch.undo()
        if when == "after":
            schedule(callback, *args, **options)
            assert started.wait(10)
        signal.raise_signal(signal.SIGINT)

    monkeypatch.setattr(portal.loop, "call_soon_threadsafe", interrupted)
    call = wait()
    try:
        with pytest.raises(KeyboardInterrupt):
            portal.run(call)
        assert inspect.getcoroutinestate(call) == inspect.CORO_CLOSED
        assert started.is_set() == (when == "after")
    finally:
        portal.close()


def test_a_signal_handler_can_close_the_client_and_exit():
    from kyora._sync import Portal

    portal = Portal()

    def leave(*_):
        portal.close()
        raise SystemExit(0)

    async def call():
        interrupt_soon()
        await asyncio.wait_for(asyncio.Event().wait(), 0.5)

    before = signal.signal(signal.SIGINT, leave)
    try:
        with pytest.raises(SystemExit):
            portal.run(call())
    finally:
        signal.signal(signal.SIGINT, before)
        portal.close()


INTERRUPTED = {
    "a command": (lambda k: k.exec.run("sb_1", {"cmd": ["x"]}), "POST cancel"),
    "a stream": (lambda k: list(k.exec.stream("sb_1", {"cmd": ["x"]})), "POST cancel"),
    "an upload": (lambda k: k.files.upload_tar("sb_1", bytes(65 << 20)), "DELETE up_1"),
    "a create in line": (lambda k: k.sandboxes.create({"wait": 60}), "DELETE q_1"),
}


@pytest.mark.parametrize("own", [False, True])
@pytest.mark.parametrize("kind", INTERRUPTED)
def test_a_call_ends_before_the_signal_handler_that_interrupts_it_has_closed_the_client(serve, kind, own):
    from test_retry import ticket

    call, last = INTERRUPTED[kind]

    async def handler(r, i):
        if r.url.path.endswith("/uploads"):
            sizes = {"partSize": 32 << 20, "maxPartBytes": 32 << 20}
            return json(201, {"uploadId": "up_1", **sizes, "expiresAt": "2026-01-02T00:00:00Z"})
        if r.url.path.endswith("/cancel"):
            return json(200, {"cancelled": True, "running": False})
        if r.method == "DELETE":
            return json(204)
        if r.url.path.endswith("/exec"):
            interrupt_soon()
            return ndjson([{"type": "started", "id": ID, "resumable": True}], hang=True)
        if r.method == "POST":
            return json(202, ticket("q_1"))
        if not interrupted:
            interrupted.append(True)
            interrupt_soon()
        await hang()

    interrupted = []
    fake = serve(handler)
    http = httpx.AsyncClient() if own else None
    kyora = Kyora(token="kyora_test", base_url=fake.url, http_client=http)

    def leave(*_):
        kyora.close()
        raise SystemExit(3)

    before = signal.signal(signal.SIGINT, leave)
    try:
        with pytest.raises(SystemExit):
            call(kyora)
    finally:
        signal.signal(signal.SIGINT, before)
    assert [f"{r.method} {r.url.path.rsplit('/', 1)[-1]}" for r in fake.requests].count(last) == 1


@pytest.mark.parametrize(
    "opens",
    [lambda k: k.exec.stream("sb_1", {"cmd": ["x"]}), lambda k: k.files.download_tar("sb_1", ["/work"])],
    ids=["exec", "download"],
)
def test_a_program_can_close_the_client_and_exit_inside_a_stream(sync, opens):
    kyora, _ = sync(lambda r, i: ndjson([{"type": "stdout", "data": "x"}], hang=True))
    with pytest.raises(SystemExit), opens(kyora) as stream:
        next(iter(stream))
        kyora.close()
        raise SystemExit(0)


def interrupted_after(call):
    def interrupted(*args, **options):
        call(*args, **options)
        raise KeyboardInterrupt

    return interrupted


@pytest.mark.parametrize("headers", [{}, {"content-encoding": "identity"}], ids=["as it is", "decoded"])
@pytest.mark.parametrize("where", ["Run.wait", "Portal.run", "Portal.next"])
def test_a_download_whose_read_was_interrupted_never_makes_a_short_file(serve, monkeypatch, where, headers):
    from kyora import _sync

    owner, name = where.split(".")
    owner = getattr(_sync, owner)
    url = serve(lambda r, i: httpx.Response(200, headers=headers, content=bytes(500_000))).url
    with Kyora(token="kyora_test", base_url=url) as kyora:
        stream = kyora.storage.objects.get_stream("b", "k")
        assert next(stream)
        with monkeypatch.context() as patched:
            patched.setattr(owner, name, interrupted_after(getattr(owner, name)))
            with pytest.raises(KeyboardInterrupt):
                next(stream)
        for _ in range(2):
            with pytest.raises(KyoraError, match="the answer broke off") as caught:
                list(stream)
            assert caught.value.code == "network_error"
        stream.close()
        assert list(stream) == []


@pytest.mark.parametrize("where", ["Run.wait", "Portal.run", "Portal.next"])
def test_a_commands_output_is_whole_after_a_read_that_was_interrupted(sync, monkeypatch, where):
    from kyora import _sync

    owner, name = where.split(".")
    owner = getattr(_sync, owner)
    frames = [{"type": "started", "id": ID, "resumable": True}]
    frames += [{"type": "stdout", "data": letter} for letter in "abcd"]
    frames += [{"type": "exit", "code": 0, "signal": None, "durationMs": 1, "timedOut": False}]
    kyora, _ = sync(lambda r, i: ndjson(frames))
    with kyora.exec.stream("sb_1", {"cmd": ["x"]}) as stream:
        seen = [next(stream).data]
        for _ in range(2):
            with monkeypatch.context() as patched:
                patched.setattr(owner, name, interrupted_after(getattr(owner, name)))
                with pytest.raises(KeyboardInterrupt):
                    next(stream)
            seen.append(next(stream).data)
        seen += [chunk.data for chunk in stream]
    assert b"".join(seen) == b"abcd" == stream.result.stdout


@pytest.mark.skipif(not hasattr(signal, "setitimer"), reason="there are no such timers here")
def test_a_signal_never_comes_between_a_chunk_and_its_reader():
    """at any moment of some hundred thousand reads; a plain popleft fails every fifth time or so"""
    import random
    from types import SimpleNamespace

    from kyora import ExecStream, SyncExecStream

    def stop(*_):
        raise KeyboardInterrupt

    def read(after):
        signal.setitimer(signal.ITIMER_REAL, after)
        for chunk in stream:
            seen.append(chunk)

    output = ExecStream(None)
    chunks = output._output.next
    stream = SyncExecStream(output, SimpleNamespace(side=None, next=lambda *_: bool(chunks)))
    before, stopped = signal.signal(signal.SIGALRM, stop), 0
    try:
        for n in range(300):
            chunks.clear()
            chunks.extend(range(30_000))
            seen = []
            try:
                read(random.Random(n).uniform(2e-5, 2e-4))
            except KeyboardInterrupt:
                stopped += 1
            assert [*seen, *chunks] == list(range(30_000))
    finally:
        signal.signal(signal.SIGALRM, before)
    # python swallows what is raised while it collects garbage
    assert stopped > 200


def test_reads_of_a_commands_output_that_were_left_behind_take_nothing(sync, monkeypatch):
    """a second interrupt came before the first read was cancelled"""
    import threading
    import time

    from kyora import _sync

    more = threading.Event()

    async def body():
        yield b'{"type":"started","id":"%s","resumable":true}\n' % ID.encode()
        while not more.is_set():
            await asyncio.sleep(0.01)
        yield b'{"type":"stdout","data":"a"}\n'
        await hang()

    kyora, _ = sync(
        lambda r, i: json(200, {"cancelled": True}) if "cancel" in r.url.path else httpx.Response(200, content=body())
    )
    with kyora.exec.stream("sb_1", {"cmd": ["x"]}) as stream:
        with monkeypatch.context() as patched:
            patched.setattr(_sync.Run, "wait", interrupted_after(lambda run: None))
            patched.setattr(_sync.Portal, "_give_up", lambda *args: None)
            with pytest.raises(KeyboardInterrupt):
                next(stream)
        threading.Timer(0.2, more.set).start()
        started = time.monotonic()
        assert next(stream).data == b"a"
        assert time.monotonic() - started < 10


def test_an_interrupt_that_loses_nothing_leaves_a_download_as_it_is(serve, monkeypatch):
    from kyora import _sync

    url = serve(lambda r, i: httpx.Response(200, content=b"whole")).url
    with Kyora(token="kyora_test", base_url=url) as kyora:
        stream = kyora.storage.objects.get_stream("b", "k")
        with monkeypatch.context() as patched:
            patched.setattr(_sync.Portal, "next", interrupted_after(lambda *args: None))
            with pytest.raises(KeyboardInterrupt):
                next(stream)
        assert next(stream) == b"whole"
        with monkeypatch.context() as patched:
            patched.setattr(_sync.Run, "wait", interrupted_after(_sync.Run.wait))
            with pytest.raises(KeyboardInterrupt):
                next(stream)
        assert list(stream) == []


def test_an_interrupt_does_not_wait_for_a_transport_that_ignores_it(monkeypatch):
    import time

    from kyora import _sync

    monkeypatch.setattr(_sync, "SETTLE", 1.0)
    closed = []

    class Deaf(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"one"
            interrupt_soon()
            until = time.monotonic() + 4
            while (left := until - time.monotonic()) > 0:
                try:
                    await asyncio.sleep(left)
                except asyncio.CancelledError:
                    pass

        async def aclose(self):
            closed.append(True)

    http = httpx.AsyncClient(transport=InMemory(lambda r, i: httpx.Response(200, stream=Deaf())))
    with Kyora(token="kyora_test", base_url="https://kyora.test", http_client=http) as kyora:
        stream = kyora.storage.objects.get_stream("b", "k")
        assert next(stream) == b"one"
        begun = time.monotonic()
        with pytest.raises(KeyboardInterrupt):
            next(stream)
        assert time.monotonic() - begun < 3
        with pytest.raises(KyoraError):
            next(stream)
        assert not closed
        stream.close()
        assert closed


@pytest.mark.parametrize("ends", ["at the limit", "at a second interrupt"])
def test_an_interrupt_does_not_wait_for_a_cleanup_that_takes_too_long(ends, monkeypatch):
    import time

    from kyora import _sync

    monkeypatch.setattr(_sync, "SETTLE", 3.0 if ends == "at the limit" else 20.0)
    portal = _sync.Portal()
    enough = asyncio.Event()

    async def call():
        interrupt_soon()
        try:
            await asyncio.Event().wait()
        finally:
            if ends == "at a second interrupt":
                interrupt_soon()
            await asyncio.wait_for(enough.wait(), 15)

    try:
        begun = time.monotonic()
        with pytest.raises(KeyboardInterrupt):
            portal.run(call())
        assert time.monotonic() - begun < 5.5
    finally:
        portal.loop.call_soon_threadsafe(enough.set)
        portal.close()


def test_an_interrupted_upload_raises_as_soon_as_it_is_aborted(sync, monkeypatch):
    import time

    from test_files import KiB, multipart

    from kyora import _client, _sync

    monkeypatch.setattr(_sync, "SETTLE", 20.0)
    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", 256 * KiB)
    deleted = []
    base = multipart(128 * KiB, stall=2)

    async def handler(r, i):
        if r.url.path.endswith("/parts/2"):
            interrupt_soon()
        if r.method == "DELETE":
            await asyncio.sleep(0.2)
            deleted.append(r.url.path)
        return await base(r, i)

    kyora, _ = sync(handler)
    begun = time.monotonic()
    with pytest.raises(KeyboardInterrupt):
        kyora.files.upload_tar("sb_1", bytes(320 * KiB))
    assert deleted == ["/v1/sandboxes/sb_1/uploads/up_1"]
    assert time.monotonic() - begun < _sync.SETTLE / 2


def test_an_interrupt_waits_until_an_answer_that_comes_late_is_closed(monkeypatch):
    import time

    from kyora import _sync

    monkeypatch.setattr(_sync, "SETTLE", 20.0)
    body = SlowClose([], hang=False, broken=False)

    async def handler(r, i):
        interrupt_soon()
        return await late(body)

    http = httpx.AsyncClient(transport=InMemory(handler))
    with Kyora(token="kyora_test", base_url="http://kyora.test", http_client=http) as kyora:
        begun = time.monotonic()
        with pytest.raises(KeyboardInterrupt):
            kyora.sandboxes.get("sb_1")
        assert body.closed
        assert time.monotonic() - begun < 4


def test_a_timeout_does_not_wait_for_the_abort_it_leaves_running(sync, monkeypatch):
    import time

    from test_files import KiB, multipart

    from kyora import _client, _http

    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", 256 * KiB)
    kyora, _ = sync(multipart(128 * KiB, stall=2, hang_delete=True))
    begun = time.monotonic()
    with pytest.raises(KyoraError, match="deadline"):
        kyora.files.upload_tar("sb_1", bytes(320 * KiB), timeout=0.3)
    assert time.monotonic() - begun < _http.CLEANUP_TIMEOUT / 2
    monkeypatch.setattr(_http, "CLEANUP_TIMEOUT", 0.1)
    kyora.close()


def test_close_lets_pending_cleanups_finish():

    from kyora._sync import Portal

    portal = Portal()
    finished = []

    async def cleanup():
        await asyncio.sleep(0.1)
        finished.append(True)

    portal.loop.call_soon_threadsafe(lambda: portal.loop.create_task(cleanup()))
    portal.close()
    assert finished == [True]


def test_close_waits_for_cleanups_that_start_others():
    from kyora._sync import Portal

    portal = Portal()
    finished = []

    async def cleanup(number):
        await asyncio.sleep(0.01)
        finished.append(number)
        if number < 5:
            portal.loop.create_task(cleanup(number + 1))

    portal.loop.call_soon_threadsafe(lambda: portal.loop.create_task(cleanup(1)))
    portal.close()
    assert finished == [1, 2, 3, 4, 5]


def test_close_waits_only_once_for_a_cleanup_that_never_ends(monkeypatch):
    import time

    from kyora import _sync

    monkeypatch.setattr(_sync, "SETTLE", 2.0)
    portal = _sync.Portal()
    enough = asyncio.Event()

    async def stubborn():
        while not enough.is_set():
            try:
                await enough.wait()
            except asyncio.CancelledError:
                pass

    portal.loop.call_soon_threadsafe(lambda: portal.loop.create_task(stubborn()))
    begun = time.monotonic()
    portal.close()
    assert 2 <= time.monotonic() - begun < 2 * _sync.SETTLE


def test_close_does_not_wait_for_a_generator_that_will_not_end(sync, monkeypatch):
    import time

    from kyora import _sync

    monkeypatch.setattr(_sync, "SETTLE", 0.5)
    kyora, _ = sync(lambda r, i: json(200, sandbox("sb_1", status="running" if i else "starting")))
    kept = []

    async def stays():
        try:
            yield
        finally:
            while True:
                try:
                    await asyncio.sleep(3600)
                except asyncio.CancelledError:
                    pass

    async def on_progress(_):
        kept.append(stays())
        await kept[-1].__anext__()

    kyora.sandboxes.wait_until_running("sb_1", interval=0.005, on_progress=on_progress)
    begun = time.monotonic()
    kyora.close()
    assert kept and time.monotonic() - begun < 5


def test_a_client_leaves_the_programs_signals_alone():
    import socket

    ours, theirs = socket.socketpair()
    ours.setblocking(False)
    before = signal.set_wakeup_fd(ours.fileno())
    try:
        kyora = Kyora(token="kyora_test", base_url="http://127.0.0.1:1")
        made = signal.set_wakeup_fd(ours.fileno())
        kyora.close()
        closed = signal.set_wakeup_fd(ours.fileno())
    finally:
        signal.set_wakeup_fd(before)
        fileno = ours.fileno()
        ours.close()
        theirs.close()
    assert made == closed == fileno


def test_close_and_context_manager():
    with Kyora(token="kyora_test") as kyora:
        assert "kyora_test" not in repr(kyora)
    assert not kyora._portal.thread.is_alive()


def test_a_client_closes_at_once_when_its_thread_starts_late(monkeypatch):
    import threading
    import time

    run = threading.Thread.run
    died = []

    def late_start(thread):
        time.sleep(0.2)
        run(thread)

    monkeypatch.setattr(threading.Thread, "run", late_start)
    monkeypatch.setattr(threading, "excepthook", died.append)
    kyora = Kyora(token="kyora_test", base_url="http://127.0.0.1:9")
    kyora.close()
    kyora.close()
    kyora._portal.thread.join(5)
    assert not kyora._portal.thread.is_alive()
    assert died == []


def test_a_second_close_does_not_wait_while_the_thread_of_the_first_ends(monkeypatch):
    import threading
    import time

    run = threading.Thread.run
    stopped, released = threading.Event(), threading.Event()

    def late_end(thread):
        run(thread)
        if thread.name == "kyora":
            stopped.set()
            released.wait(30)

    monkeypatch.setattr(threading.Thread, "run", late_end)
    kyora = Kyora(token="kyora_test", base_url="http://127.0.0.1:9")
    first = threading.Thread(target=kyora.close)
    first.start()
    try:
        assert stopped.wait(5)
        begun = time.monotonic()
        kyora.close()
        assert time.monotonic() - begun < 5
    finally:
        released.set()
        first.join(20)
    assert not first.is_alive() and not kyora._portal.thread.is_alive()


def test_a_streamed_call_keeps_its_deadline_through_the_body(sync):
    import time

    import httpx
    from fakes import Lines

    kyora, _ = sync(lambda r, i: httpx.Response(200, stream=Lines(["partial"], hang=True, broken=False)))
    begun = time.monotonic()
    with pytest.raises(KyoraError) as caught:
        kyora.call("pullFiles", path={"id": "sb_1"}, query={"path": ["/work"]}, timeout=0.5)
    assert caught.value.code == "timeout"
    assert time.monotonic() - begun < 2


def test_close_waits_for_an_upload_abort_still_running(sync, monkeypatch):

    from test_files import KiB, multipart

    from kyora import _client

    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", 256 * KiB)
    deleted = []
    base = multipart(128 * KiB, stall=2)

    async def handler(r, i):
        if r.method == "DELETE":
            await asyncio.sleep(0.2)
            deleted.append(r.url.path)
            return json(204)
        return await base(r, i)

    kyora, _ = sync(handler)
    with pytest.raises(KyoraError, match="deadline"):
        kyora.files.upload_tar("sb_1", bytes(320 * KiB), timeout=0.3)
    kyora.close()
    assert deleted == ["/v1/sandboxes/sb_1/uploads/up_1"]


def test_close_sends_the_abort_of_an_upload_over_an_http_client_of_ones_own(sync, monkeypatch):
    import threading

    from test_files import KiB, multipart

    from kyora import _client, _sync

    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", 256 * KiB)
    monkeypatch.setattr(_sync, "SETTLE", 0.5)
    began = threading.Event()
    base = multipart(128 * KiB, stall=2)

    def handler(r, i):
        if r.method == "PUT" and r.url.path.endswith("/2"):
            began.set()
        return json(204) if r.method == "DELETE" else base(r, i)

    kyora, requests = sync(handler, http_client=httpx.AsyncClient())
    ended = in_threads(lambda: kyora.files.upload_tar("sb_1", bytes(320 * KiB)))
    assert began.wait(10)
    kyora.close()
    assert isinstance(ended()[0], BaseException)
    assert [r.url.path for r in requests if r.method == "DELETE"] == ["/v1/sandboxes/sb_1/uploads/up_1"]


def test_an_interrupted_call_waits_for_a_cleanup_that_its_cleanup_starts():
    """the ticket's delete, whose first answer breaks off and takes longer to close than the second one to come"""
    from test_retry import ticket

    events = []

    class Broken(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"{"
            raise httpx.ReadError("connection reset")

        async def aclose(self):
            await asyncio.sleep(1)
            events.append("closed")

    async def handler(r, i):
        if r.method == "GET":
            interrupt_soon()
            await hang()
        if r.method == "DELETE":
            events.append("deleted")
            return json(204) if len(events) > 1 else httpx.Response(200, stream=Broken())
        return json(202, ticket("q_1"))

    http = httpx.AsyncClient(transport=InMemory(handler))
    with Kyora(token="kyora_test", base_url="https://kyora.test", http_client=http) as kyora:
        with pytest.raises(KeyboardInterrupt):
            kyora.sandboxes.create({"wait": 30})
        assert events == ["deleted", "deleted", "closed"]


def test_what_an_interrupted_call_answers_anyway_is_closed():
    import threading
    import time

    from kyora._sync import Portal

    portal = Portal()
    closed = []
    done = threading.Event()

    class Stream:
        async def aclose(self):
            closed.append(True)
            done.set()

    async def call():
        interrupt()
        time.sleep(0.2)
        return Stream()

    try:
        with pytest.raises(KeyboardInterrupt):
            portal.run(call())
        assert done.wait(5)
    finally:
        portal.close()
    assert closed == [True]


def test_pages_and_domains_block_and_pass_their_arguments(sync):
    def handler(r, i):
        if r.url.path.startswith("/v1/domains"):
            return json(204) if r.method == "DELETE" else json(201, domain("docs.example.com", page="docs-site"))
        return error(404, "not_found") if r.method == "DELETE" else json(201, page("docs-site", "build/42/"))

    kyora, requests = sync(handler)
    assert kyora.pages.publish({"name": "docs-site", "bucket": "site", "prefix": "build/42/"}).name == "docs-site"
    assert kyora.domains.create("docs.example.com", page="docs-site", dcv="txt", timeout=5).page == "docs-site"
    assert kyora.domains.delete("docs.example.com") is True
    assert kyora.pages.delete("docs-site") is False
    assert requests[1].json == {"hostname": "docs.example.com", "page": "docs-site", "dcv": "txt"}


def test_raw_download_break_is_a_network_error(sync):
    import httpx
    from fakes import Lines

    kyora, _ = sync(lambda r, i: httpx.Response(200, stream=Lines(["partial"], hang=False, broken=True)))
    with pytest.raises(KyoraError) as caught:
        kyora.call("getObject", path={"name": "b", "objectKey": "k"})
    assert (caught.value.code, caught.value.operation) == ("network_error", "getObject")


def test_raw_download_break_does_not_show_the_token():
    import httpx
    from fakes import InMemory

    class Breaks(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"partial"
            raise httpx.ReadTimeout("slow kyora_test")

    http = httpx.AsyncClient(transport=InMemory(lambda r, i: httpx.Response(200, stream=Breaks())))
    with Kyora(token="kyora_test", base_url="https://kyora.test", http_client=http) as kyora:
        with pytest.raises(KyoraError, match=r"^getObject: the answer broke off \(slow \[token\]\)$"):
            kyora.call("getObject", path={"name": "b", "objectKey": "k"})


def test_raw_download_expired_before_read_is_a_timeout(sync, monkeypatch):
    import httpx
    from fakes import Lines

    body = Lines(["a"], hang=True, broken=False)
    kyora, _ = sync(lambda r, i: httpx.Response(200, stream=body))
    call = kyora.aio.call

    async def delayed(*args, **kwargs):
        response = await call(*args, **kwargs)
        await asyncio.sleep(0.6)
        assert response.is_closed and await released(body)
        return response

    monkeypatch.setattr(kyora.aio, "call", delayed)
    with pytest.raises(KyoraError) as caught:
        kyora.call("getObject", path={"name": "b", "objectKey": "k"}, timeout=0.5)
    assert (caught.value.code, caught.value.operation) == ("timeout", "getObject")


@pytest.mark.parametrize("timeout", [None, 20])
@pytest.mark.parametrize("kind", [SystemExit, KeyboardInterrupt, asyncio.CancelledError])
def test_a_callback_can_end_the_program(sync, kind, timeout):
    import concurrent.futures

    ending = kind(3)

    def handler(r, i):
        return (
            ndjson([{"type": "stdout", "data": "x"}], hang=True) if r.method == "POST" else json(200, sandbox("sb_1"))
        )

    def leave(stream, data):
        raise ending

    kyora, _ = sync(handler)
    with pytest.raises((SystemExit, KeyboardInterrupt, concurrent.futures.CancelledError)) as caught:
        kyora.exec.run("sb_1", {"cmd": ["x"]}, on_output=leave, timeout=timeout)
    if kind is not asyncio.CancelledError:
        assert caught.value is ending
    assert kyora.sandboxes.get("sb_1").id == "sb_1"


def slow_to_close():
    """a portal whose close waits for the second event, and sets the first when it has begun"""
    from kyora import _sync

    begun, enough = asyncio.Event(), asyncio.Event()

    async def closer():
        begun.set()
        await enough.wait()

    portal = _sync.Portal(closer)

    async def closing():
        await begun.wait()

    return portal, lambda: asyncio.run_coroutine_threadsafe(closing(), portal.loop).result(5), enough


def in_threads(*works):
    """runs them at the same time and answers what each returned or raised"""
    import threading

    ended = [None] * len(works)

    def run(number, work):
        try:
            ended[number] = work()
        except BaseException as error:
            ended[number] = error

    threads = [threading.Thread(target=run, args=each, daemon=True) for each in enumerate(works)]
    for thread in threads:
        thread.start()

    def join():
        for thread in threads:
            thread.join(10)
            assert not thread.is_alive()
        return ended

    return join


def test_threads_can_close_a_client_at_the_same_time_and_calls_are_refused_meanwhile():
    portal, closing, enough = slow_to_close()
    loop = portal.loop
    join = in_threads(portal.close, portal.close, portal.close)
    closing()
    with pytest.raises(RuntimeError, match="closed"):
        portal.run(asyncio.sleep(0))
    loop.call_soon_threadsafe(enough.set)
    assert join() == [None] * 3
    assert loop.is_closed() and not portal.thread.is_alive()
    with pytest.raises(RuntimeError, match="closed"):
        portal.run(asyncio.sleep(0))


def test_a_call_that_comes_as_the_loop_ends_is_refused(monkeypatch):
    import threading

    from kyora._sync import Portal

    portal = Portal()
    close, schedule = portal.loop.close, portal.loop.call_soon_threadsafe
    joins, scheduled = [], threading.Event()

    def last(callback, *args, **options):
        schedule(callback, *args, **options)
        scheduled.set()

    def close_late():
        monkeypatch.setattr(portal.loop, "call_soon_threadsafe", last)
        joins.append(in_threads(lambda: portal.run(asyncio.sleep(0)), portal.close))
        assert scheduled.wait(5)
        close()

    monkeypatch.setattr(portal.loop, "close", close_late)
    portal.close()
    refused, closed = joins[0]()
    assert isinstance(refused, RuntimeError) and closed is None


@pytest.mark.parametrize("leaves", [True, False], ids=["raises", "returns"])
def test_a_signal_handler_can_close_the_client_while_it_closes(leaves):
    portal, closing, enough = slow_to_close()

    def handle(*_):
        portal.loop.call_soon_threadsafe(enough.set)
        portal.close()
        if leaves:
            raise SystemExit(3)

    before = signal.signal(signal.SIGINT, handle)
    try:
        portal.loop.call_soon_threadsafe(interrupt_soon)
        if leaves:
            with pytest.raises(SystemExit):
                portal.close()
        else:
            portal.close()
        assert portal.loop.is_closed()
    finally:
        signal.signal(signal.SIGINT, before)


def test_an_interrupted_close_raises_at_once_and_goes_on():
    import time

    portal, closing, enough = slow_to_close()
    portal.loop.call_soon_threadsafe(interrupt_soon)
    begun = time.monotonic()
    with pytest.raises(KeyboardInterrupt):
        portal.close()
    assert time.monotonic() - begun < 4
    portal.loop.call_soon_threadsafe(enough.set)
    portal.thread.join(5)
    assert not portal.thread.is_alive()
    portal.close()


def test_an_interrupted_call_does_not_wait_for_the_cleanups_of_other_calls(sync, monkeypatch):
    import time

    from test_files import KiB, multipart

    from kyora import _client, _http, _sync

    monkeypatch.setattr(_sync, "SETTLE", 20.0)
    monkeypatch.setattr(_http, "CLEANUP_TIMEOUT", 8.0)
    monkeypatch.setattr(_client, "SINGLE_UPLOAD_BYTES", 256 * KiB)
    base = multipart(128 * KiB, stall=2, hang_delete=True)

    async def handler(r, i):
        if r.url.path == "/v1/me":
            interrupt_soon()
            await asyncio.Event().wait()
        return await base(r, i)

    kyora, requests = sync(handler)
    with pytest.raises(KyoraError, match="deadline"):
        kyora.files.upload_tar("sb_1", bytes(320 * KiB), timeout=0.3)
    begun = time.monotonic()
    with pytest.raises(KeyboardInterrupt):
        kyora.me()
    assert time.monotonic() - begun < 4
