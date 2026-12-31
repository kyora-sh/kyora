"""what a program does with a client around a fork and at its end, each in an interpreter of its own"""

import os
import signal
import subprocess
import sys
import textwrap
import time

import httpx
import pytest
from fakes import Lines, error, hang, json, ndjson, sandbox

forks = pytest.mark.skipif(not hasattr(os, "fork"), reason="there is no fork here")

START = """
import asyncio, os, signal, sys, threading, time, warnings
warnings.filterwarnings("ignore", "This process", DeprecationWarning)
import atexit
# what an exit handler from before the import does
at_last = []
atexit.register(lambda: [work() for work in at_last])
from kyora import AsyncKyora, Kyora, KyoraError, _engine
url = sys.argv[1]

def child(work):
    sys.stdout.flush()
    pid = os.fork()
    if pid:
        assert os.waitpid(pid, 0)[1] == 0, "the child failed"
        return
    code = 1
    try:
        work()
        code = 0
    finally:
        sys.stdout.flush()
        os._exit(code)
"""


@pytest.fixture
def program(serve):
    """runs a script against a fake and answers what it wrote; it has to end well and say nothing on stderr"""

    def run(handler, script, meanwhile=lambda process: None, code=0, start=START):
        fake = serve(handler)
        source = start + textwrap.dedent(script)
        process = subprocess.Popen(
            [sys.executable, "-c", source, fake.url],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env={**os.environ, "KYORA_TOKEN": "kyora_test", "PYTHONPATH": os.pathsep.join(sys.path)},
        )
        try:
            meanwhile(process)
            out, err = process.communicate(timeout=40)
        finally:
            process.kill()
        assert (err, process.returncode) == ("", code)
        return out.split(), fake.requests

    return run


def account(r, i):
    return json(200, sandbox(r.url.path.rsplit("/", 1)[-1]))


@forks
def test_a_blocking_client_goes_on_in_a_forks_child(program):
    out, requests = program(
        account,
        """
        kyora = Kyora(base_url=url)
        print(kyora.sandboxes.get("sb_1").id, flush=True)
        def work():
            print(kyora.sandboxes.get("sb_2").id, flush=True)
            child(lambda: print(kyora.sandboxes.get("sb_3").id))
            kyora.close()
            try:
                kyora.sandboxes.get("sb_4")
            except RuntimeError:
                print("closed")
        child(work)
        print(kyora.sandboxes.get("sb_5").id)
        kyora.close()
        child(kyora.close)
        """,
    )
    assert out == ["sb_1", "sb_2", "sb_3", "closed", "sb_5"]
    assert [r.url.path[-1] for r in requests] == ["1", "2", "3", "5"]


@forks
def test_an_async_client_goes_on_in_a_forks_child(program):
    out, _ = program(
        account,
        """
        kyora = AsyncKyora(base_url=url)
        async def get(id):
            print((await kyora.sandboxes.get(id)).id, flush=True)
        async def main():
            await get("sb_1")
            child(lambda: asyncio.run(get("sb_2")))
            await get("sb_3")
        asyncio.run(main())
        child(lambda: asyncio.run(get("sb_4")))
        async def last():
            await get("sb_5")
            await kyora.aclose()
        asyncio.run(last())
        """,
    )
    assert out == ["sb_1", "sb_2", "sb_3", "sb_4", "sb_5"]


@forks
@pytest.mark.parametrize("client", ["blocking", "async"])
def test_multiprocessing_can_fork_after_a_call(program, client):
    out, _ = program(
        account,
        f"""
        import multiprocessing
        if {client == "blocking"}:
            kyora = Kyora(base_url=url)
            get = lambda id: print(kyora.sandboxes.get(id).id, flush=True)
        else:
            kyora = AsyncKyora(base_url=url)
            get = lambda id: print(asyncio.run(kyora.sandboxes.get(id)).id, flush=True)
        get("sb_1")
        process = multiprocessing.get_context("fork").Process(target=get, args=("sb_2",))
        process.start()
        process.join()
        assert process.exitcode == 0
        get("sb_3")
        """,
    )
    assert out == ["sb_1", "sb_2", "sb_3"]


@forks
def test_a_stream_of_the_parent_does_nothing_in_a_forks_child(program):
    import asyncio

    child_ended = asyncio.Event()

    class Halves(Lines):
        async def __aiter__(self):
            yield self.chunks[0]
            await child_ended.wait()
            yield self.chunks[1]
            await hang()

    def handler(r, i):
        if r.method == "GET" and "sb_go" in r.url.path:
            child_ended.set()
            return json(200, sandbox("sb_go"))
        lines = [b'{"type": "stdout", "data": "x"}\n', b'{"type": "stdout", "data": "y"}\n']
        return httpx.Response(200, stream=Halves(lines if "exec" in r.url.path else [b"one", b"two"], True, False))

    out, requests = program(
        handler,
        """
        kyora = Kyora(base_url=url)
        exec, download = kyora.exec.stream("sb_1", {"cmd": ["x"]}), kyora.files.download_tar("sb_1", ["/work"])
        print(next(exec).data.decode(), next(download).decode())
        def work():
            begun = time.monotonic()
            for stream in (exec, download):
                try:
                    next(stream)
                except RuntimeError as refused:
                    print("parent" in str(refused))
                stream.close()
            print(time.monotonic() - begun < 2)
        child(work)
        kyora.sandboxes.get("sb_go")
        print(next(exec).data.decode(), next(download).decode())
        exec.close()
        kyora.close()
        """,
    )
    assert out == ["x", "one", "True", "True", "True", "y", "two"]
    assert [r.method for r in requests].count("DELETE") <= 1


@forks
def test_an_http_client_used_before_a_fork_is_refused_in_the_child(program):
    def handler(r, i):
        if r.url.path.endswith("/sandboxes"):
            return json(200, {"sandboxes": [sandbox("sb_1"), sandbox("sb_2")], "next_cursor": "more"})
        return account(r, i)

    out, requests = program(
        handler,
        """
        import httpx
        used, unused = (Kyora(base_url=url, http_client=httpx.AsyncClient()) for _ in range(2))
        print(used.sandboxes.get("sb_1").id)
        def work():
            try:
                used.sandboxes.get("sb_2")
            except RuntimeError as refused:
                print("fork" in str(refused))
            print(unused.sandboxes.get("sb_3").id)
        child(work)
        half = used.sandboxes.iterate()
        next(half)
        def leave():
            with used:
                half.close()
        child(leave)
        print(used.sandboxes.get("sb_4").id)
        """,
    )
    assert out == ["sb_1", "True", "sb_3", "sb_4"]
    assert len(requests) == 4


@forks
@pytest.mark.parametrize("bound", ["", "timeout=20"], ids=["unbounded", "bounded"])
def test_a_forks_child_drops_a_download_of_its_parents_http_client_and_does_nothing(program, bound):
    import asyncio

    go = asyncio.Event()

    class Halves(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b"one"
            await go.wait()
            yield b"two"

    def handler(r, i):
        if r.url.path.endswith("/sb_go"):
            go.set()
            return account(r, i)
        return httpx.Response(200, stream=Halves())

    out, _ = program(
        handler,
        f"""
        import httpx
        async def main():
            loop = asyncio.get_running_loop()
            async with httpx.AsyncClient() as http:
                kyora = AsyncKyora(base_url=url, http_client=http)
                streams = [await kyora.files.download_tar("sb_1", ["/work"], {bound})]
                print((await anext(streams[0])).decode())
                def work():
                    calls = []
                    loop.call_soon_threadsafe = lambda *args, **_: calls.append(args)
                    streams.clear()
                    print(len(calls))
                child(work)
                await kyora.sandboxes.get("sb_go")
                print((await anext(streams[0])).decode())
                await streams[0].aclose()
        asyncio.run(main())
        """,
    )
    assert out == ["one", "0", "two"]


@forks
def test_a_signal_handler_can_close_the_client_as_a_forks_child_begins_to_use_it(program):
    out, _ = program(
        account,
        """
        kyora = Kyora(base_url=url)
        kyora.sandboxes.get("sb_1")
        def work():
            from kyora import _sync
            def leave(*_):
                kyora.close()
                sys.exit(3)
            signal.signal(signal.SIGTERM, leave)
            signal.alarm(20)
            made = _sync.Side.__init__
            def interrupted(side):
                _sync.Side.__init__ = made
                made(side)
                signal.raise_signal(signal.SIGTERM)
            _sync.Side.__init__ = interrupted
            try:
                kyora.sandboxes.get("sb_2")
            except SystemExit:
                print("left")
        child(work)
        """,
    )
    assert out == ["left"]


@pytest.mark.parametrize("method", ["spawn", pytest.param("fork", marks=forks)])
def test_a_process_of_multiprocessing_ends_after_the_calls_of_its_threads(program, method, tmp_path):
    import asyncio

    async def handler(r, i):
        await asyncio.sleep(1)
        return account(r, i)

    # spawn imports the function, so it needs a file
    (tmp_path / "work.py").write_text(
        textwrap.dedent("""
        import threading
        from kyora import Kyora
        def work(url):
            kyora = Kyora(base_url=url)
            threading.Thread(target=lambda: print(kyora.sandboxes.get("sb_1").id, flush=True)).start()
        """)
    )
    out, _ = program(
        handler,
        f"""
        import multiprocessing
        sys.path.insert(0, {str(tmp_path)!r})
        from work import work
        process = multiprocessing.get_context({method!r}).Process(target=work, args=(url,), daemon=True)
        process.start()
        process.join(20)
        assert process.exitcode == 0, process.exitcode
        """,
    )
    assert out == ["sb_1"]


@pytest.mark.parametrize("left", ["pages", "stream"])
def test_what_is_left_half_read_does_not_hold_up_the_end_of_a_program(program, left):
    def handler(r, i):
        if "exec" in r.url.path:
            return ndjson([{"type": "stdout", "data": "x"}], hang=True)
        return json(200, {"sandboxes": [sandbox("sb_1"), sandbox("sb_2")], "next_cursor": "more"})

    out, _ = program(
        handler,
        f"""
        kyora = Kyora(base_url=url)
        def output():
            with kyora.exec.stream("sb_1", {{"cmd": ["x"]}}) as stream:
                yield from stream
        half = kyora.sandboxes.iterate() if {left == "pages"} else output()
        next(half)
        print("read")
        """,
    )
    assert out == ["read"]


def restoring(delete):
    """a restore that never gets to run"""

    def handler(r, i):
        if r.method == "DELETE":
            return delete()
        if r.method == "POST":
            return json(201, sandbox("sb_1", status="restoring"))
        return hang()

    return handler


RESTORE = """
import time
kyora = Kyora(base_url=url)
try:
    kyora.snapshots.restore("snap_1", timeout=0.5)
except KyoraError as error:
    print(error.code, flush=True)
"""


def deletes(requests):
    return [r.url.path for r in requests if r.method == "DELETE"]


def test_the_end_of_a_program_waits_for_the_delete_of_a_sandbox_nobody_got(program):
    import asyncio

    gone = []

    async def delete():
        await asyncio.sleep(1)
        gone.append(True)
        return json(204)

    out, requests = program(restoring(delete), RESTORE)
    assert out == ["timeout"]
    assert deletes(requests) == ["/v1/sandboxes/sb_1"] and gone == [True]


def slowly(gone):
    """a delete that takes a second"""
    import asyncio

    async def delete():
        await asyncio.sleep(1)
        gone.append(True)
        return json(204)

    return restoring(delete)


def test_the_end_waits_for_it_when_an_exit_handler_was_the_first_to_import_the_package(program):
    gone = []
    script = f"""
        def last():
            exec("from kyora import Kyora, KyoraError\\n" + {RESTORE!r}, globals())
        atexit.register(last)
        """
    out, requests = program(slowly(gone), script, start="import atexit, sys\nurl = sys.argv[1]\n")
    assert out == ["timeout"]
    assert deletes(requests) == ["/v1/sandboxes/sb_1"] and gone == [True]


def test_the_end_waits_for_it_when_a_thread_that_is_still_there_imported_the_package(program):
    gone = []
    script = f"""
        def work():
            exec("from kyora import Kyora, KyoraError\\n" + {RESTORE!r}, globals())
            over.set()
            time.sleep(60)
        over = threading.Event()
        threading.Thread(target=work, daemon=True).start()
        over.wait()
        """
    out, requests = program(slowly(gone), script, start="import sys, threading, time\nurl = sys.argv[1]\n")
    assert out == ["timeout"]
    assert deletes(requests) == ["/v1/sandboxes/sb_1"] and gone == [True]


@forks
@pytest.mark.parametrize("where", ["the program", "an exit handler"])
def test_the_end_of_a_forks_child_waits_for_it_too(program, where):
    gone = []
    script = f"""
        def fork():
            if os.fork():
                os.wait()
            else:
                exec({RESTORE!r}, globals())
        fork() if {where == "the program"} else at_last.append(fork)
        """
    out, requests = program(slowly(gone), script)
    assert out == ["timeout"]
    assert deletes(requests) == ["/v1/sandboxes/sb_1"] and gone == [True]


@forks
@pytest.mark.parametrize("thread", ["its own", "another"])
def test_the_end_of_a_process_of_multiprocessing_waits_for_it_too(program, thread):
    gone = []
    script = f"""
        import multiprocessing
        def restore():
            exec({RESTORE!r}, globals())
        def work():
            restore() if {thread == "its own"} else threading.Thread(target=restore).start()
        process = multiprocessing.get_context("fork").Process(target=work)
        process.start()
        process.join()
        assert process.exitcode == 0
        """
    out, requests = program(slowly(gone), script)
    assert out == ["timeout"]
    assert deletes(requests) == ["/v1/sandboxes/sb_1"] and gone == [True]


@forks
def test_a_process_of_multiprocessing_can_wait_for_all_its_threads(program):
    out, _ = program(
        account,
        """
        import multiprocessing
        def work():
            with Kyora(base_url=url) as kyora:
                print(kyora.sandboxes.get("sb_1").id, flush=True)
            for thread in threading.enumerate():
                if thread is not threading.main_thread():
                    thread.join()
        process = multiprocessing.get_context("fork").Process(target=work, daemon=True)
        process.start()
        process.join(20)
        assert process.exitcode == 0, process.exitcode
        """,
    )
    assert out == ["sb_1"]


@forks
@pytest.mark.parametrize("second", ["Process", "fork", "executor"])
def test_a_process_of_multiprocessing_can_start_another_one(program, second):
    out, _ = program(
        account,
        f"""
        import concurrent.futures, multiprocessing
        context = multiprocessing.get_context("fork")
        def call(name):
            with Kyora(base_url=url) as kyora:
                return kyora.sandboxes.get(name).id
        def work():
            call("sb_1")
            if {second == "executor"}:
                with concurrent.futures.ProcessPoolExecutor(1, mp_context=context) as pool:
                    print(pool.submit(call, "sb_2").result(), flush=True)
            elif {second == "Process"}:
                process = context.Process(target=call, args=("sb_2",))
                process.start()
                process.join()
                print(process.exitcode, flush=True)
            elif child := os.fork():
                print(os.waitpid(child, 0)[1], flush=True)
            else:
                call("sb_2")
        process = context.Process(target=work)
        process.start()
        process.join()
        assert process.exitcode == 0
        """,
    )
    assert out == ["sb_2" if second == "executor" else "0"]


@forks
def test_a_pool_that_ends_its_processes_loses_no_delete(program):
    gone = []
    script = f"""
        import multiprocessing
        def work(_):
            exec({RESTORE!r}, globals())
        with multiprocessing.get_context("fork").Pool(1) as pool:
            pool.map(work, [1])
        """
    out, requests = program(slowly(gone), script)
    assert out == ["timeout"]
    assert deletes(requests) == ["/v1/sandboxes/sb_1"] and gone == [True]


def test_the_end_waits_for_a_delete_that_takes_longer_than_the_interrupted_call_waits(program):
    answers = []

    def delete():
        answers.append(503 if len(answers) < 3 else 204)
        return json(204) if answers[-1] == 204 else error(503, "unavailable", headers={"retry-after": "2"})

    out, _ = program(
        restoring(delete),
        """
        from fakes import interrupt
        kyora = Kyora(base_url=url)
        threading.Timer(1, interrupt).start()
        try:
            kyora.snapshots.restore("snap_1")
        except KeyboardInterrupt:
            print("interrupted")
        """,
    )
    assert out == ["interrupted"]
    assert answers == [503, 503, 503, 204]


@pytest.mark.parametrize("left", ["run", "stream"])
def test_the_end_does_not_wait_for_a_command_that_is_only_left_behind(program, left):
    ended = []

    def handler(r, i):
        started = {"type": "started", "id": "ex_1", "key": "k", "resumable": True}
        return ndjson([started, {"type": "stdout", "data": "x"}], hang=True)

    def follow(process):
        assert process.stdout.readline() == "left\n"
        begun = time.monotonic()
        process.wait(30)
        ended.append(time.monotonic() - begun)

    script = f"""
        kyora, go = Kyora(base_url=url), threading.Event()
        def run():
            kyora.exec.run("sb_1", {{"cmd": ["x"]}}, on_output=lambda *_: go.set())
        if {left == "run"}:
            threading.Thread(target=run, daemon=True).start()
            go.wait()
        else:
            stream = kyora.exec.stream("sb_1", {{"cmd": ["x"]}})
            next(stream)
        print("left", flush=True)
        """
    _, requests = program(handler, script, follow)
    assert ended[0] < 5
    assert [r.url.path for r in requests] == ["/v1/sandboxes/sb_1/exec"]


def test_the_end_of_a_program_waits_only_so_long(program):
    begun = time.monotonic()
    program(restoring(hang), "_engine.CLOSE_TIMEOUT = 1.0\n" + RESTORE)
    assert time.monotonic() - begun < 15


@pytest.mark.skipif(sys.platform == "win32", reason="a console's Ctrl-C reaches the tests too")
def test_an_interrupt_ends_the_wait_at_the_end_of_a_program(program):
    ended = []

    def interrupt(process):
        assert process.stdout.readline() == "timeout\n"
        time.sleep(1)
        process.send_signal(signal.SIGINT)
        ended.append(time.monotonic())

    program(restoring(hang), RESTORE, interrupt)
    assert time.monotonic() - ended[0] < 5


@pytest.mark.skipif(sys.platform == "win32", reason="a console's Ctrl-C reaches the tests too")
@pytest.mark.parametrize(
    "starts", ["the program", "an exit handler", "another thread", "the one before", "both", "an executor"]
)
def test_one_interrupt_ends_a_program_that_waits_for_a_thread(serve, starts):
    """Sent while Python waits: one that comes as a thread ends is lost, without this package too. Once an exit
    handler starts another thread, Python 3.15 waits for all of them again."""
    script = f"""
        def work():
            while threading.main_thread().is_alive():
                time.sleep(0.01)
            time.sleep(0.5)
            print("waiting", flush=True)
            time.sleep({3 if starts == "both" else 60})
        def first():
            time.sleep(0.5)
            start()
        def again():
            print("waiting", flush=True)
            threading.Timer(1, again).start()
        def job():
            print("waiting", flush=True)
            time.sleep(1)
        start = threading.Thread(target=work).start
        if {starts == "an exit handler"}:
            atexit.register(start)
        elif {starts == "another thread"}:
            threading.Thread(target=first).start()
        elif {starts == "the one before"}:
            threading.Timer(0.5, again).start()
        elif {starts == "an executor"}:
            from concurrent.futures import ThreadPoolExecutor
            pool = ThreadPoolExecutor(1)
            for _ in range(20):
                pool.submit(job)
        else:
            start()
        def call():
            print(Kyora(base_url=url).sandboxes.get("sb_1").id, flush=True)
        if {starts == "both"}:
            atexit.register(threading.Thread(target=call).start)
        """
    process = subprocess.Popen(
        [sys.executable, "-c", START + textwrap.dedent(script), serve(account).url],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        env={**os.environ, "KYORA_TOKEN": "kyora_test", "PYTHONPATH": os.pathsep.join(sys.path)},
    )
    try:
        # only from Python 3.15 on does a program wait for what an exit handler started
        if process.stdout.readline() == "waiting\n":
            time.sleep(0.3)
            process.send_signal(signal.SIGINT)
        else:
            assert starts == "an exit handler" and sys.version_info < (3, 15)
        process.wait(10)
        assert starts != "both" or sys.version_info < (3, 15) or process.stdout.read() == "sb_1\n"
    finally:
        process.kill()
        process.communicate()


LATE = {
    "blocking": """
        kyora = Kyora(base_url=url)
        def work():
            print(kyora.sandboxes.get("sb_2").id)
            with kyora.exec.stream("sb_1", {"cmd": ["x"]}) as stream:
                print(*[chunk.data.decode() for chunk in stream])
    """,
    "async": """
        kyora = AsyncKyora(base_url=url)
        async def main():
            print((await kyora.sandboxes.get("sb_2")).id)
            async with kyora.exec.stream("sb_1", {"cmd": ["x"]}) as stream:
                print(*[chunk.data.decode() async for chunk in stream])
        def work():
            asyncio.run(main())
    """,
    "begun before": """
        kyora, loop = AsyncKyora(base_url=url), asyncio.new_event_loop()
        async def begin():
            stream = kyora.exec.stream("sb_1", {"cmd": ["x"]})
            first = await stream.__anext__()
            return loop.create_task(kyora.sandboxes.get("sb_2")), first, stream
        task, first, stream = loop.run_until_complete(begin())
        async def rest():
            return [first, *[chunk async for chunk in stream]]
        def work():
            print(loop.run_until_complete(task).id)
            print(*[chunk.data.decode() for chunk in loop.run_until_complete(rest())])
            loop.close()
    """,
    "on another thread": """
        kyora, aio, loop = Kyora(base_url=url), AsyncKyora(base_url=url), asyncio.new_event_loop()
        ready, answers = threading.Event(), []
        def answer():
            ready.wait()
            answers.append(kyora.sandboxes.get("sb_2").id)
        thread = threading.Thread(target=answer, daemon=True)
        thread.start()
        threading.Thread(target=loop.run_forever, daemon=True).start()
        def work():
            ready.set()
            thread.join()
            print(*answers)
            run = aio.exec.run("sb_1", {"cmd": ["x"]})
            print(asyncio.run_coroutine_threadsafe(run, loop).result().stdout.decode())
    """,
}


@pytest.mark.parametrize("calls", LATE)
def test_an_exit_handler_from_before_the_import_can_still_call(program, calls):
    def handler(r, i):
        if "exec" not in r.url.path:
            return account(r, i)
        exit = {"type": "exit", "code": 0, "signal": None, "durationMs": 1, "timedOut": False}
        return ndjson([{"type": "stdout", "data": "x"}, exit])

    out, _ = program(handler, textwrap.dedent(LATE[calls]) + "at_last.append(work)\n")
    assert out == ["sb_2", "x"]


@forks
def test_a_process_that_an_exit_handler_starts_can_call(program):
    out, _ = program(
        account,
        """
        import multiprocessing
        def work():
            print(Kyora(base_url=url).sandboxes.get("sb_2").id, flush=True)
        def last():
            process = multiprocessing.get_context("fork").Process(target=work)
            process.start()
            process.join()
            assert process.exitcode == 0
        at_last.append(last)
        print(Kyora(base_url=url).sandboxes.get("sb_1").id, flush=True)
        """,
    )
    assert out == ["sb_1", "sb_2"]


@pytest.mark.parametrize("imports", ["the program", "an exit handler"])
def test_a_thread_that_an_exit_handler_starts_does_not_hold_up_the_end(program, imports):
    """Python 3.15 waits for that thread, so its call needs an answer"""
    import asyncio

    async def handler(r, i):
        await asyncio.sleep(0.5)
        return account(r, i)

    out, _ = program(
        handler,
        """
        def last():
            from kyora import Kyora
            kyora = Kyora(base_url=url)
            print(kyora.sandboxes.get("sb_1").id, flush=True)
            threading.Thread(target=lambda: print(kyora.sandboxes.get("sb_2").id, flush=True)).start()
        atexit.register(last)
        """,
        start=START if imports == "the program" else "import atexit, sys, threading\nurl = sys.argv[1]\n",
    )
    assert out == ["sb_1", "sb_2"] or sys.version_info < (3, 15)


@pytest.mark.parametrize("call", ['kyora.sandboxes.get("sb_1")', 'asyncio.run(aio.sandboxes.get("sb_1"))'])
def test_a_thread_that_still_calls_as_a_program_ends_says_nothing(program, call):
    out, _ = program(
        account,
        f"""
        kyora, aio, go = Kyora(base_url=url), AsyncKyora(base_url=url), threading.Event()
        class Held:
            def close(self):
                pass
            def __del__(self):
                go.set()
                time.sleep(0.5)
        def work():
            go.wait()
            {call}
        threading.Thread(target=work, daemon=True).start()
        atexit.register(Held().close)
        """,
    )
    assert out == []


def test_a_program_ends_only_when_the_native_thread_has_left_the_interpreter(program):
    """a message that is being handed over as the program ends, which crashes Python 3.10 to 3.13"""
    begun = time.monotonic()
    out, _ = program(
        account,
        """
        kyora = Kyora(base_url=url)
        kyora.sandboxes.get("sb_1")
        inside, take = threading.Event(), _engine.Call.__call__
        def slowly(call, *message):
            inside.set()
            time.sleep(0.5)
            print("left", flush=True)
            take(call, *message)
        _engine.Call.__call__ = slowly
        threading.Thread(target=kyora.sandboxes.get, args=("sb_2",), daemon=True).start()
        inside.wait()
        """,
    )
    assert out == ["left"]
    assert time.monotonic() - begun < 15


@pytest.mark.parametrize("call", ['kyora.sandboxes.delete("sb_2")', 'asyncio.run(aio.sandboxes.delete("sb_2"))'])
def test_a_call_on_the_native_thread_is_refused_and_not_a_deadlock(program, call):
    """the collector can run a __del__ on any thread, also on the one that hands over the answers"""
    out, _ = program(
        account,
        f"""
        kyora, aio = Kyora(base_url=url), AsyncKyora(base_url=url)
        take = _engine.Call.__call__
        def deletes(call, *message):
            _engine.Call.__call__ = take
            try:
                {call}
            except RuntimeError:
                print("refused")
            take(call, *message)
        _engine.Call.__call__ = deletes
        print(kyora.sandboxes.get("sb_1").id)
        """,
    )
    assert out == ["refused", "sb_1"]


@pytest.mark.parametrize("call", ['self.kyora.sandboxes.get("sb_1")', 'asyncio.run(self.aio.sandboxes.get("sb_1"))'])
@pytest.mark.parametrize("registers", ["the program", "the last exit handler"])
def test_an_object_that_an_exit_handler_holds_can_call_until_the_last_one_has_run(program, registers, call):
    out, _ = program(
        account,
        f"""
        class Held:
            kyora, aio = Kyora(base_url=url), AsyncKyora(base_url=url)
            def close(self):
                pass
            def __del__(self):
                try:
                    print({call}.id, flush=True)
                except RuntimeError:
                    print("refused", flush=True)
                self.kyora.close()
        def register():
            atexit.register(Held().close)
        register() if {registers == "the program"} else at_last.append(register)
        """,
    )
    assert out == ["sb_1" if registers == "the program" else "refused"]


@pytest.mark.parametrize("client", ["blocking", "async"])
def test_a_program_can_end_while_calls_run(program, client):
    def handler(r, i):
        return ndjson([{"type": "stdout", "data": "x"}], hang=True) if "exec" in r.url.path else hang()

    calls = {
        "blocking": """
            kyora = Kyora(base_url=url)
            for _ in range(5):
                threading.Thread(target=kyora.me, daemon=True).start()
            stream = kyora.exec.stream("sb_1", {"cmd": ["x"]})
            print(next(stream).data.decode())
        """,
        "async": """
            async def main():
                kyora = AsyncKyora(base_url=url)
                stream = kyora.exec.stream("sb_1", {"cmd": ["x"]})
                print((await stream.__anext__()).data.decode(), flush=True)
                sys.exit(0)
            asyncio.run(main())
        """,
    }
    out, _ = program(handler, textwrap.dedent(calls[client]))
    assert out == ["x"]
