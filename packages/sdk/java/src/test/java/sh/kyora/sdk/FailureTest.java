package sh.kyora.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import sh.kyora.sdk.model.CreateSandboxRequest;
import sh.kyora.sdk.model.CreateSnapshotRequest;
import sh.kyora.sdk.model.ExecRequest;
import sh.kyora.sdk.model.SandboxStatus;

/** What happens when kyora, the network or the caller gives up half way. */
@Timeout(60)
class FailureTest {
    private static final String TOKEN = "kyora_sample";
    private static final ExecRequest COMMAND = ExecRequest.builder().cmd("true").build();
    private static final String STARTED = "{\"type\":\"started\",\"id\":\"ex_a\",\"resumable\":true}\n";

    private interface Reply {
        void to(HttpExchange exchange) throws IOException;
    }

    private final BlockingQueue<Reply> replies = new LinkedBlockingQueue<>();
    private final BlockingQueue<String> requests = new LinkedBlockingQueue<>();
    private HttpServer server;

    @BeforeEach
    void start() throws IOException {
        server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.setExecutor(Executors.newCachedThreadPool(task -> {
            Thread thread = new Thread(task);
            thread.setDaemon(true);
            return thread;
        }));
        server.createContext("/", exchange -> {
            exchange.getRequestBody().readAllBytes();
            Reply reply = replies.poll();
            requests.add(exchange.getRequestMethod() + " " + exchange.getRequestURI().getPath());
            if (reply == null) json(404, "{}").to(exchange);
            else reply.to(exchange);
        });
        server.start();
    }

    @AfterEach
    void stop() {
        server.stop(0);
    }

    private Kyora client(String token, RetryOptions retry) {
        return Kyora.builder().baseUrl("http://127.0.0.1:" + server.getAddress().getPort()).token(token).retry(retry).build();
    }

    private Kyora client() {
        return client(TOKEN, RetryOptions.NONE);
    }

    private static Reply json(int status, String body) {
        return exchange -> {
            open(status, body).to(exchange);
            exchange.close();
        };
    }

    /** an answer that never ends */
    private static Reply open(int status, String body) {
        return exchange -> {
            exchange.sendResponseHeaders(status, 0);
            exchange.getResponseBody().write(body.getBytes(StandardCharsets.UTF_8));
            exchange.getResponseBody().flush();
        };
    }

    /** a request nothing answers */
    private static Reply silence() {
        return exchange -> {};
    }

    private static ExecOptions window(long ms) {
        return ExecOptions.builder().reattachWindow(Duration.ofMillis(ms)).build();
    }

    private String request() throws InterruptedException {
        return requests.poll(10, TimeUnit.SECONDS);
    }

    @Test
    void closingDuringARecoveryPauseSendsNothingMore() throws InterruptedException {
        replies.add(json(200, ""));
        ExecStream stream = client().exec().stream("sb_a", COMMAND);
        CompletableFuture.runAsync(stream::close, CompletableFuture.delayedExecutor(50, TimeUnit.MILLISECONDS));
        assertThrows(CancellationException.class, stream::hasNext);
        assertEquals("POST /v1/sandboxes/sb_a/exec", request());
        assertNull(requests.poll(600, TimeUnit.MILLISECONDS));
    }

    @Test
    void closingEndsARecoveryRequestThatNothingAnswers() throws InterruptedException {
        replies.add(json(200, ""));
        replies.add(silence());
        ExecStream stream = client().exec().stream("sb_a", COMMAND);
        CompletableFuture<Boolean> read = CompletableFuture.supplyAsync(stream::hasNext);
        request();
        request();
        stream.close();
        long closed = System.nanoTime();
        assertInstanceOf(CancellationException.class, assertThrows(ExecutionException.class, () -> read.get(20, TimeUnit.SECONDS)).getCause());
        assertTrue(System.nanoTime() - closed < TimeUnit.SECONDS.toNanos(5));
        assertNull(requests.poll(600, TimeUnit.MILLISECONDS));
    }

    @Test
    void aSilentRecoveryStreamEndsWithTheWindow() {
        replies.add(json(200, ""));
        replies.add(open(200, ""));
        assertEquals("stream_lost", assertThrows(ExecDetachedException.class, () -> client().exec().run("sb_a", COMMAND, window(800))).code());
    }

    @Test
    void unknownFramesDoNotEndTheRecoveryWindow() {
        replies.add(json(200, ""));
        replies.add(open(200, "{}\n{\"type\":\"future\"}\n"));
        ExecOptions options = ExecOptions.builder().reattachWindow(Duration.ofSeconds(1)).timeout(Duration.ofSeconds(4)).build();
        assertEquals("stream_lost", assertThrows(ExecDetachedException.class, () -> client().exec().run("sb_a", COMMAND, options)).code());
        assertEquals(2, requests.size());
    }

    @Test
    void aStalledErrorAnswerByKeyLastsNoLongerThanTheWindow() {
        replies.add(json(200, ""));
        replies.add(open(500, "{"));
        assertEquals("stream_lost", assertThrows(ExecDetachedException.class, () -> client().exec().run("sb_a", COMMAND, window(800))).code());
        assertEquals(2, requests.size());
    }

    private static final String CLOUD_PING = "{\"type\":\"ping\",\"from\":\"cloud\"}\n";
    private static final String HELD = "{\"type\":\"started\"}\n" + CLOUD_PING + "{\"type\":\"stdout\",\"data\":\"hi\"}\n";

    /** an answer of `first`, and of `rest` once the caller is back */
    private static Reply afterwards(String first, CountDownLatch back, String rest) {
        return exchange -> {
            open(200, first).to(exchange);
            pause(back, 20_000);
            pause(new CountDownLatch(1), 100);
            exchange.getResponseBody().write(rest.getBytes(StandardCharsets.UTF_8));
            exchange.getResponseBody().flush();
        };
    }

    private static void pause(CountDownLatch until, long ms) {
        try {
            until.await(ms, TimeUnit.MILLISECONDS);
        } catch (InterruptedException stopped) {
            throw new IllegalStateException(stopped);
        }
    }

    /** holds each output for longer than the idle time */
    private static ExecOptions slow(CountDownLatch back) {
        return ExecOptions.builder().idle(Duration.ofSeconds(1)).onOutput(output -> {
            pause(new CountDownLatch(1), 1_500);
            back.countDown();
        }).build();
    }

    @Test
    void theTimeOnOutputTakesIsNotSilence() {
        CountDownLatch back = new CountDownLatch(1);
        replies.add(afterwards(HELD, back, "{\"type\":\"exit\",\"code\":0}\n"));
        assertTrue(client().exec().run("sb_a", COMMAND, slow(back)).succeeded());
    }

    @Test
    void aMachineThatIsSilentAfterASlowOnOutputStillEndsTheStream() {
        CountDownLatch back = new CountDownLatch(1);
        replies.add(afterwards(HELD, back, CLOUD_PING));
        long began = System.nanoTime();
        assertEquals("stream_lost", assertThrows(ExecDetachedException.class, () -> client().exec().run("sb_a", COMMAND, slow(back))).code());
        assertTrue(System.nanoTime() - began > TimeUnit.MILLISECONDS.toNanos(1_500 + 500));
    }

    @Test
    void aStreamThatIsReadLateWasNotSilentUntilThen() {
        CountDownLatch back = new CountDownLatch(1);
        replies.add(afterwards("", back, "{\"type\":\"exit\",\"code\":0}\n"));
        try (ExecStream stream = client().exec().attachStream("sb_a", "ex_a", ByteOffsets.START, slow(back))) {
            pause(new CountDownLatch(1), 1_500);
            back.countDown();
            assertTrue(stream.result().succeeded());
        }
        assertEquals(1, requests.size());
    }

    /** an answer whose connection closes before its body is whole */
    private static Reply cut(int status) {
        return exchange -> {
            exchange.sendResponseHeaders(status, 50);
            exchange.getResponseBody().write('{');
            exchange.getResponseBody().flush();
            exchange.close();
        };
    }

    private static final String HI = "{\"type\":\"stdout\",\"data\":\"hi\"}\n";

    private static void assertLocated(String code, KyoraException error) {
        assertEquals(code, error.code());
        ExecDetachedException located = assertInstanceOf(ExecDetachedException.class, error);
        assertEquals(Optional.of("ex_a"), located.execId());
        assertTrue(located.key().isPresent());
        assertEquals(new ByteOffsets(2, 0), located.offsets());
    }

    @Test
    void aCutErrorAnswerToAReattachIsOneFailedTry() {
        for (int status : new int[] {500, 404}) {
            replies.add(json(200, STARTED + HI));
            replies.add(cut(status));
            replies.add(json(200, "{\"type\":\"attached\",\"id\":\"ex_a\"}\n{\"type\":\"exit\",\"code\":0}\n"));
            ExecResult result = client().exec().run("sb_a", COMMAND);
            assertTrue(result.succeeded());
            assertEquals("hi", result.stdoutText());
        }
        assertEquals(6, requests.size());
    }

    @Test
    void aStalledErrorAnswerToAReattachLastsNoLongerThanTheWindow() {
        replies.add(json(200, STARTED + HI));
        replies.add(open(503, "{"));
        assertLocated("stream_lost", assertThrows(KyoraException.class, () -> client().exec().run("sb_a", COMMAND, window(800))));
    }

    @Test
    void theDeadlineStillEndsAStalledReattach() {
        replies.add(json(200, STARTED + HI));
        replies.add(open(503, "{"));
        ExecOptions options = ExecOptions.builder().timeout(Duration.ofSeconds(1)).build();
        assertLocated("timeout", assertThrows(KyoraException.class, () -> client().exec().run("sb_a", COMMAND, options)));
    }

    @Test
    void onlyAnInvalidPathBeforeStartIsALocalError() {
        KyoraException local = assertThrows(KyoraException.class, () -> client().exec().attach("..", "ex_a"));
        assertEquals("invalid_request", local.code());
        assertEquals(0, local.status());
        assertFalse(local instanceof ExecDetachedException);
        assertTrue(requests.isEmpty());

        replies.add(json(200, STARTED.replace("ex_a", "..") + HI));
        ExecRequest keyed = COMMAND.toBuilder().key("mine").build();
        ExecDetachedException error = assertThrows(ExecDetachedException.class, () -> client().exec().run("sb_a", keyed));
        assertEquals("invalid_request", error.code());
        assertEquals(Optional.of(".."), error.execId());
        assertEquals(Optional.of("mine"), error.key());
        assertEquals(new ByteOffsets(2, 0), error.offsets());
    }

    @Test
    void everyFinalErrorOfAStartedCommandSaysWhereItWas() {
        replies.add(json(200, STARTED + HI));
        replies.add(json(404, "{\"error\":\"exec_not_found\"}"));
        assertLocated("exec_not_found", assertThrows(KyoraException.class, () -> client().exec().run("sb_a", COMMAND)));
        replies.add(json(200, STARTED.replace("\"id\"", "\"key\":\"k\",\"id\"") + HI + "{\"type\":\"error\",\"message\":\"gone\"}\n"));
        assertLocated("exec_error", assertThrows(KyoraException.class, () -> client().exec().run("sb_a", COMMAND)));
    }

    @Test
    void outputBeforeStartedStillLocatesAnExecError() {
        replies.add(json(200, HI + "{\"type\":\"error\"}\n"));
        ExecRequest keyed = COMMAND.toBuilder().key("mine").build();
        ExecDetachedException error = assertThrows(ExecDetachedException.class, () -> client().exec().run("sb_a", keyed));
        assertEquals("exec_error", error.code());
        assertEquals(Optional.empty(), error.execId());
        assertEquals(Optional.of("mine"), error.key());
        assertEquals(new ByteOffsets(2, 0), error.offsets());
    }

    @Test
    void aDeadlineStillBoundsCachedOutputAndRows() throws InterruptedException {
        Kyora kyora = client();
        replies.add(json(200, STARTED + HI));
        replies.add(json(200, "{\"sandboxes\":[{\"id\":\"sb_a\"}]}"));
        Instant deadline = Instant.now().plusSeconds(1);
        try (ExecStream stream = kyora.exec().stream("sb_a", COMMAND, ExecOptions.builder().deadline(deadline).build())) {
            assertTrue(stream.hasNext());
            var rows = kyora.sandboxes().iterate(ListOptions.builder().deadline(deadline).build()).iterator();
            assertTrue(rows.hasNext());
            Thread.sleep(1_100);
            assertLocated("timeout", assertThrows(ExecDetachedException.class, stream::next));
            KyoraException expired = assertThrows(KyoraException.class, rows::next);
            assertEquals("timeout", expired.code());
            assertEquals(Optional.of("listSandboxes"), expired.operation());
        }
        assertEquals(2, requests.size());
    }

    @Test
    void keepsTheTokenOutOfWhatKyoraEchoes() {
        replies.add(json(200, STARTED + "{\"type\":\"error\",\"message\":\"no " + TOKEN + "\"}\n"));
        KyoraException failed = assertThrows(KyoraException.class, () -> client().exec().run("sb_a", COMMAND));
        assertEquals("exec in sb_a: no [token]", failed.getMessage());

        replies.add(json(200, STARTED + "{\"type\":\"detached\",\"reason\":\"no " + TOKEN + "\"}\n"));
        KyoraException lost = assertThrows(KyoraException.class, () -> client().exec().run("sb_a", COMMAND, window(0)));
        assertTrue(lost.getMessage().contains("no [token]"), lost.getMessage());

        replies.add(json(201, "{\"id\":\"snap_a\",\"status\":\"failed\",\"error\":\"no " + TOKEN + "\"}"));
        KyoraException snapshot = assertThrows(KyoraException.class, () -> client().snapshots().create("sb_a"));
        assertEquals("snapshot snap_a failed: no [token]", snapshot.getMessage());
    }

    @Test
    void stopsReadingAnEndlessErrorAnswer() {
        replies.add(open(502, "x".repeat(2 * 1024 * 1024)));
        KyoraException error = assertThrows(KyoraException.class, () -> client().me());
        assertEquals("http_502", error.code());
        assertEquals("getMe: " + "x".repeat(200), error.getMessage());
    }

    @Test
    void stopsReadingAnEndlessJsonAnswer() {
        replies.add(open(200, "[" + " ".repeat(65 * 1024 * 1024)));
        KyoraException error = assertThrows(KyoraException.class, () -> client().me());
        assertEquals("bad_response", error.code());
        assertEquals(200, error.status());
    }

    @Test
    void oneExtraByteEndsAnOversizedJsonAnswer() {
        replies.add(open(200, "[" + " ".repeat(64 * 1024 * 1024)));
        CallOptions options = CallOptions.builder().timeout(Duration.ofSeconds(10)).build();
        assertMalformed(200, "getMe", assertThrows(KyoraException.class, () -> client().me(options)));
    }

    @Test
    void stopsReadingAnEndlessLine() {
        replies.add(open(200, STARTED + "x".repeat(33 * 1024 * 1024)));
        KyoraException error = assertThrows(KyoraException.class, () -> client().exec().run("sb_a", COMMAND, window(0)));
        assertEquals("stream_lost", error.code());
        assertTrue(error.getMessage().contains("a line longer than"), error.getMessage());
    }

    @Test
    void anInterruptWinsOverAnExitThatAlreadyArrived() {
        replies.add(json(200, STARTED + "{\"type\":\"stdout\",\"data\":\"hi\"}\n{\"type\":\"exit\",\"code\":0}\n"));
        ExecOptions options = ExecOptions.builder().onOutput(output -> Thread.currentThread().interrupt()).build();
        assertThrows(CancellationException.class, () -> client().exec().run("sb_a", COMMAND, options));
        assertTrue(Thread.interrupted());
    }

    @Test
    void aDownloadEndsAtItsTimeoutWithBytesLeft() throws IOException, InterruptedException {
        replies.add(json(200, "hello"));
        try (InputStream stream = client().storage().objects().getStream("b", "k", CallOptions.builder().timeout(Duration.ofSeconds(1)).build())) {
            assertEquals('h', stream.read());
            Thread.sleep(1_100);
            assertEquals("timeout", assertThrows(KyoraException.class, stream::read).code());
        }
    }

    /** a source that blocks until it is closed, whatever interrupts it */
    private static final class Stuck extends InputStream {
        final CountDownLatch closed = new CountDownLatch(1);

        @Override
        public int read() {
            while (true) {
                try {
                    closed.await();
                    return -1;
                } catch (InterruptedException ignored) {
                    // like a blocking socket read
                }
            }
        }

        @Override
        public void close() {
            closed.countDown();
        }
    }

    @Test
    void anAbandonedUploadClosesItsSource() throws InterruptedException {
        Stuck source = new Stuck();
        PutOptions options = PutOptions.builder().timeout(Duration.ofMillis(200)).build();
        assertEquals("timeout", assertThrows(KyoraException.class, () -> client().storage().objects().put("b", "k", source, options)).code());
        assertTrue(source.closed.await(5, TimeUnit.SECONDS));

        Stuck raw = new Stuck();
        CallInput input = CallInput.builder().path("name", "b").path("objectKey", "k").body(raw).build();
        assertEquals("timeout", assertThrows(KyoraException.class, () -> client().call(Operation.PUT_OBJECT, input, CallOptions.builder().timeout(Duration.ofMillis(200)).build())).code());
        assertTrue(raw.closed.await(5, TimeUnit.SECONDS));
    }

    @Test
    void abandonedReadsCannotExhaustMoreThanFourThreads() {
        AtomicInteger started = new AtomicInteger();
        Stuck gate = new Stuck();
        InputStream ignoresClose = new InputStream() {
            @Override
            public int read() {
                started.incrementAndGet();
                return gate.read();
            }
        };
        try {
            for (int i = 0; i < 6; i++) {
                Upload upload = Upload.of("putObject", Bound.after(200), ignoresClose);
                assertEquals("timeout", assertThrows(KyoraException.class, upload::whole).code());
            }
            assertEquals(4, started.get());
        } finally {
            gate.close();
        }
        Upload next = Upload.of("putObject", Bound.after(2_000), InputStream.nullInputStream());
        assertEquals(0, next.whole().length());
        assertEquals(4, started.get());
    }

    @Test
    void anInterruptedUploadIsAbortedBeforeTheCallReturns() {
        Thread caller = Thread.currentThread();
        replies.add(json(201, "{\"uploadId\":\"up_a\",\"partSize\":1048576,\"maxPartBytes\":1048576}"));
        replies.add(exchange -> caller.interrupt());
        replies.add(json(204, ""));
        assertThrows(CancellationException.class, () -> client().files().uploadTar("sb_a", new byte[Upload.SINGLE_BYTES + 1]));
        assertTrue(Thread.interrupted());
        assertEquals(3, requests.size());
        assertTrue(List.copyOf(requests).get(2).startsWith("DELETE "), requests.toString());
    }

    @Test
    void runningOutOfPartsAbortsBeforeTheNextPut() {
        replies.add(json(201, "{\"uploadId\":\"up_a\",\"maxPartBytes\":65536,\"maxParts\":1}"));
        replies.add(json(200, "{\"partNumber\":1,\"etag\":\"e1\"}"));
        replies.add(json(200, "{}"));
        KyoraException error = assertThrows(KyoraException.class, () -> client().storage().objects().put("b", "k", new byte[Upload.SINGLE_BYTES + 1]));
        assertEquals("invalid_request", error.code());
        String path = " /v1/storage/buckets/b/o/k";
        assertEquals(List.of("POST" + path, "PUT" + path, "DELETE" + path), List.copyOf(requests));
    }

    @Test
    void theRetriesOfASnapshotCallHoldForItsCreateOnly() {
        Kyora kyora = client(TOKEN, RetryOptions.DEFAULT);
        Duration soon = Duration.ZERO;
        replies.add(json(201, "{\"id\":\"snap_a\",\"status\":\"creating\"}"));
        replies.add(json(503, "{}"));
        replies.add(json(200, "{\"id\":\"snap_a\",\"status\":\"ready\"}"));
        assertEquals("ready", kyora.snapshots().create("sb_a", CreateSnapshotRequest.builder().build(), SnapshotOptions.builder().retry(RetryOptions.NONE).interval(soon).build()).status());
        assertEquals(3, requests.size());
        requests.clear();
        replies.add(json(201, "{\"id\":\"sb_a\",\"status\":\"starting\"}"));
        replies.add(json(503, "{}"));
        replies.add(json(200, "{\"id\":\"sb_a\",\"status\":\"running\"}"));
        RestoreOptions options = RestoreOptions.builder().idempotencyKey("mine").retry(RetryOptions.NONE).interval(soon).build();
        assertEquals(SandboxStatus.RUNNING, kyora.snapshots().restore("snap_a", CreateSandboxRequest.builder().build(), options).status());
        assertEquals(3, requests.size());
    }

    private static void assertMalformed(int status, String operation, KyoraException error) {
        assertEquals("bad_response", error.code());
        assertEquals(status, error.status());
        assertEquals(Optional.of(operation), error.operation());
    }

    @Test
    void aMalformedAnswerKeepsItsStatusWhenNoticedLater() {
        Kyora kyora = client();
        replies.add(json(202, "{\"status\":\"creating\"}"));
        assertMalformed(202, "createSnapshot", assertThrows(KyoraException.class, () -> kyora.snapshots().create("sb_a")));
        replies.add(json(201, "{\"id\":\"sb_a\"}"));
        assertMalformed(201, "createSandbox", assertThrows(KyoraException.class, () -> kyora.snapshots().restore("snap_a")));
        replies.clear();
        replies.add(json(200, "{\"sandboxes\":[{\"id\":\"sb_a\",\"labels\":\"x\"}]}"));
        assertMalformed(200, "listSandboxes", assertThrows(KyoraException.class, () -> kyora.sandboxes().list(ListOptions.builder().labels(Map.of("a", "b")).build())));
        replies.add(json(200, "{\"done\":true,\"deleted\":true,\"objectsDeleted\":1}"));
        assertMalformed(200, "deleteBucket", assertThrows(KyoraException.class, () -> kyora.storage().buckets().delete("b")));
    }

    @Test
    void nestedModelsKeepTheirResponseContext() {
        Kyora kyora = client();
        replies.add(json(200, "{\"sandboxes\":[{}]}"));
        var sandbox = kyora.sandboxes().list().items().get(0);
        assertMalformed(200, "listSandboxes", assertThrows(KyoraException.class, sandbox::id));
        replies.add(json(200, "{\"you\":{}}"));
        var you = kyora.regions().you();
        assertMalformed(200, "listRegions", assertThrows(KyoraException.class, you::region));
        replies.add(json(202, "{\"status\":\"queued\",\"ticket\":\"t1\"}"));
        var ticket = kyora.sandboxes().ticket("t1").ticket().orElseThrow();
        assertMalformed(202, "getQueueTicket", assertThrows(KyoraException.class, ticket::position));
    }

    @Test
    void anOverflowingCancellationAnswerIsNotAnArgumentError() {
        replies.add(json(200, "{\"cancelled\":1e309}"));
        assertMalformed(200, "cancelExec", assertThrows(KyoraException.class, () -> client().exec().cancel("sb_a", "ex_a")));
    }

    @Test
    void runningCanBeAbsentButNotNull() {
        replies.add(json(200, "{\"cancelled\":true,\"running\":null}"));
        assertMalformed(200, "cancelExec", assertThrows(KyoraException.class, () -> client().exec().cancel("sb_a", "ex_a")));
    }

    @Test
    void rawInputOverridesADefaultKeyWithoutHidingConflicts() {
        Kyora kyora = client();
        CallOptions options = CallOptions.builder().header("Idempotency-Key", "default").build();
        CallInput.Builder input = CallInput.builder().body(Map.of()).header("idempotency-key", "chosen");
        replies.add(exchange -> json(201, "{\"key\":\"" + exchange.getRequestHeaders().getFirst("Idempotency-Key") + "\"}").to(exchange));
        try (RawResponse response = kyora.call(Operation.CREATE_SANDBOX, input.build(), options)) {
            assertEquals(Map.of("key", "chosen"), response.json());
        }
        CallInput conflict = input.header("IDEMPOTENCY-KEY", "other").build();
        assertThrows(IllegalArgumentException.class, () -> kyora.call(Operation.CREATE_SANDBOX, conflict, options));
        assertEquals(1, requests.size());
    }

    @Test
    void serverCodesThatMatchSdkNamesUseTheHttpStatus() {
        Kyora kyora = client(TOKEN, RetryOptions.builder().maxAttempts(2).baseDelay(Duration.ZERO).build());
        for (String code : List.of("timeout", "network_error", "bad_response", "stream_lost", "exec_error")) {
            String body = "{\"error\":\"" + code + "\"}";
            replies.add(json(401, body));
            KyoraException error = assertThrows(KyoraException.class, kyora::me);
            assertEquals(code, error.code());
            assertEquals(ErrorClass.AUTH, error.errorClass());
            assertFalse(error.retryable());
            replies.add(json(503, body));
            replies.add(json(200, "{\"ok\":true}"));
            assertTrue(kyora.health().ok());
        }
        assertEquals(15, requests.size());
    }

    @Test
    void anInvalidAdapterArgumentFailsTheProcess() throws IOException, InterruptedException {
        String java = System.getProperty("java.home") + "/bin/java";
        Process adapter = new ProcessBuilder(java, "-cp", System.getProperty("java.class.path"), "conformance/Adapter.java")
                .redirectErrorStream(true).start();
        try {
            String call = """
                    {"op":"call","client":{"baseUrl":"http://localhost","token":"sample"},"method":"storage.buckets.delete","args":{"name":"b"},"options":{"force":"x"}}
                    """;
            try (var input = adapter.getOutputStream()) {
                input.write(call.getBytes(StandardCharsets.UTF_8));
            }
            String output = new String(adapter.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
            assertTrue(adapter.waitFor() != 0, output);
            assertTrue(output.contains("ClassCastException"), output);
            assertFalse(output.contains("caller_error"), output);
        } finally {
            adapter.destroyForcibly();
        }
    }

    @Test
    void aQueuePollGivesUpOnADelayPastTheCap() {
        replies.add(json(202, "{\"status\":\"queued\",\"ticket\":\"t1\"}"));
        replies.add(json(503, "{\"error\":\"do_reset\",\"retryAfterMs\":31000}"));
        KyoraException error = assertThrows(KyoraException.class, () -> client().sandboxes().create(CreateSandboxRequest.builder().waitSeconds(100).build()));
        assertEquals("do_reset", error.code());
        assertEquals(List.of("POST /v1/sandboxes", "GET /v1/queue/t1", "DELETE /v1/queue/t1"), List.copyOf(requests));
    }

    @Test
    void recoveryHonoursTheClientCapEvenWithoutTransportRetries() {
        Kyora kyora = client(TOKEN, RetryOptions.builder().maxRetryAfter(Duration.ofSeconds(1)).build());
        Reply reset = json(503, "{\"error\":\"do_reset\",\"retryAfterMs\":2000}");
        replies.add(json(202, "{\"status\":\"queued\",\"ticket\":\"t1\"}"));
        replies.add(reset);
        replies.add(exchange -> {
            exchange.sendResponseHeaders(204, -1);
            exchange.close();
        });
        CreateOptions options = CreateOptions.builder().retry(RetryOptions.NONE).build();
        KyoraException error = assertThrows(KyoraException.class, () -> kyora.sandboxes().create(CreateSandboxRequest.builder().build(), options));
        assertEquals("do_reset", error.code());
        assertEquals(List.of("POST /v1/sandboxes", "GET /v1/queue/t1", "DELETE /v1/queue/t1"), List.copyOf(requests));
        replies.add(json(200, STARTED + HI));
        replies.add(reset);
        assertLocated("do_reset", assertThrows(KyoraException.class, () -> kyora.exec().run("sb_a", COMMAND)));
        assertEquals(5, requests.size());
    }

    @Test
    void aBlankQueueTicketIsMalformedEvenWithAnId() {
        replies.add(json(202, "{\"status\":\"queued\",\"ticket\":\"  \",\"id\":\"sb_a\"}"));
        assertMalformed(202, "createSandbox", assertThrows(KyoraException.class, () -> client().sandboxes().create()));
        assertEquals(1, requests.size());
    }

    @Test
    void aCreatedAnswerIsNeverATicket() {
        replies.add(json(201, "{\"status\":\"queued\",\"ticket\":\"t1\"}"));
        assertMalformed(201, "getQueueTicket", assertThrows(KyoraException.class, () -> client().sandboxes().ticket("t1")));
    }

    @Test
    void takesTheEnvironmentsTokenAsItIs() {
        for (String token : List.of(" ", TOKEN + "\n", " " + TOKEN)) {
            Kyora.Builder builder = Kyora.builder();
            builder.environment = Map.of("KYORA_TOKEN", token);
            assertFalse(assertThrows(IllegalArgumentException.class, builder::build).getMessage().contains(TOKEN));
        }
        Kyora.Builder empty = Kyora.builder();
        empty.environment = Map.of("KYORA_TOKEN", "", "KYORA_VMS_URL", " ");
        assertTrue(empty.build().toString().contains("token=none"));
    }

    @Test
    void redactionLeavesTheRetryRulesAlone() {
        replies.add(json(503, "{\"error\":\"busy\",\"retryable\":false,\"message\":\"no retry\"}"));
        KyoraException error = assertThrows(KyoraException.class, () -> client("retry", RetryOptions.DEFAULT).me());
        assertFalse(error.retryable());
        assertEquals(1, requests.size());
        assertEquals("getMe: no [token]", error.getMessage());
        assertTrue(error.body().containsKey("[token]able"));
    }

    @Test
    void aTokenInsideAnErrorCodeDoesNotEndRecovery() {
        for (String token : List.of("key", "exec_key_unknown")) {
            Kyora kyora = client(token, RetryOptions.NONE);
            Reply unknown = json(404, "{\"error\":\"exec_key_unknown\",\"retryAfterMs\":0}");
            replies.add(json(500, "{}"));
            replies.add(unknown);
            replies.add(json(200, "{\"type\":\"exit\",\"code\":0}\n"));
            assertTrue(kyora.exec().run("sb_a", COMMAND).succeeded());
            replies.add(unknown);
            KyoraException error = assertThrows(KyoraException.class, kyora::me);
            assertFalse(error.code().contains(token));
            assertFalse(error.getMessage().contains(token));
            assertFalse(error.body().toString().contains(token));
        }
    }

    @Test
    void encodedEchoesStayOutOfDiagnostics() {
        byte[] bytes = TOKEN.getBytes(StandardCharsets.US_ASCII);
        for (String echo : List.of("kyora%255Fsample", "kyora\\u005fsample", HexFormat.of().formatHex(bytes), Base64.getEncoder().encodeToString(bytes))) {
            replies.add(json(403, echo));
            KyoraException error = assertThrows(KyoraException.class, () -> client().me());
            assertFalse(error.getMessage().contains(echo));
            assertTrue(error.getMessage().contains("[token]"));
        }
    }

    @Test
    void anInfiniteRetryDelayFallsBackToTheHeader() {
        replies.add(exchange -> {
            exchange.getResponseHeaders().add("retry-after", "2");
            json(503, "{\"retryAfterMs\":1e309}").to(exchange);
        });
        assertEquals(Optional.of(Duration.ofSeconds(2)), assertThrows(KyoraException.class, () -> client().me()).retryAfter());
    }
}
