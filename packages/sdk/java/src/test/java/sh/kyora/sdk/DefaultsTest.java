package sh.kyora.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.io.InputStream;
import java.net.Authenticator;
import java.net.CookieHandler;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.Flow;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Consumer;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import sh.kyora.sdk.model.CreateSandboxRequest;
import sh.kyora.sdk.model.CreateSnapshotRequest;
import sh.kyora.sdk.model.ExecRequest;

/** The default timeouts, read off the waits the SDK asks for instead of waited out. */
@Timeout(30)
class DefaultsTest {
    private static final ExecRequest COMMAND = ExecRequest.builder().cmd("true").build();

    private final Waits waits = new Waits();

    private Kyora client(Duration timeout) {
        return Kyora.builder().baseUrl("http://localhost").token("sample").httpClient(waits).timeout(timeout).build();
    }

    /** the wait of the last request, which times out at once */
    private long lastWait(Kyora kyora, Consumer<Kyora> call) {
        assertEquals("timeout", assertThrows(KyoraException.class, () -> call.accept(kyora)).code());
        return waits.asked.get(waits.asked.size() - 1);
    }

    private static void assertSeconds(double expected, long nanos) {
        assertEquals(expected, nanos / 1e9, 2);
    }

    @Test
    void ofCalls() {
        Kyora kyora = Kyora.builder().baseUrl("http://localhost").httpClient(waits).build();
        assertSeconds(30, lastWait(kyora, Kyora::me));
        assertSeconds(120, lastWait(kyora, k -> k.sandboxes().create()));
        assertSeconds(100 + 60, lastWait(kyora, k -> k.sandboxes().create(CreateSandboxRequest.builder().waitSeconds(100).build())));
        assertSeconds(600, lastWait(kyora, k -> k.files().uploadTar("sb_a", new byte[1])));
        assertSeconds(600, lastWait(kyora, k -> k.storage().objects().put("b", "k", new byte[1])));
        assertEquals(Long.MAX_VALUE, lastWait(kyora, k -> k.storage().objects().get("b", "k")));
        assertEquals(Long.MAX_VALUE, lastWait(kyora, k -> k.files().downloadTar("sb_a", List.of("/work"))));
    }

    @Test
    void ofWaitingForAState() {
        Kyora patient = client(Duration.ofHours(10));
        assertSeconds(3600, lastWait(patient, k -> k.sandboxes().waitUntilRunning("sb_a")));
        waits.answers.add(new Answer(200, Map.of(), "{\"id\":\"snap_a\",\"status\":\"creating\"}", true));
        assertSeconds(3600, lastWait(patient, k -> k.snapshots().create("sb_a", CreateSnapshotRequest.builder().build(), SnapshotOptions.builder().interval(Duration.ZERO).build())));
        assertSeconds(120, waits.asked.get(waits.asked.size() - 2));
        waits.answers.add(new Answer(201, Map.of(), "{\"id\":\"sb_a\",\"status\":\"starting\"}", true));
        waits.answers.add(new Answer(200, Map.of(), "{\"id\":\"sb_a\",\"status\":\"starting\"}", true));
        RestoreOptions soon = RestoreOptions.builder().idempotencyKey("mine").interval(Duration.ZERO).build();
        assertSeconds(3600, lastWait(patient, k -> k.snapshots().restore("snap_a", CreateSandboxRequest.builder().build(), soon)));
    }

    @Test
    void ofCommands() {
        Kyora kyora = client(Defaults.TIMEOUT);
        waits.answers.add(new Answer(400, Map.of(), "{}", true));
        assertThrows(KyoraException.class, () -> kyora.exec().run("sb_a", ExecRequest.builder().cmd("cat").stdin("x".repeat(1_600_000)).build()));
        assertSeconds(120 + 100, waits.asked.get(0));
        assertSeconds(30, lastWait(kyora, k -> k.exec().attach("sb_a", "ex_a")));

        waits.answers.add(new Answer(200, Map.of("x-kyora-keepalive-ms", List.of("1000")), "", false));
        ExecStream stream = kyora.exec().stream("sb_a", COMMAND);
        assertSeconds(60, stream.live.idleLeft());
        stream.detach();
    }

    /** a rejoin waits no longer than what is left of the window, which the first pause already shortened */
    @Test
    void ofReattaching() {
        Kyora kyora = client(Defaults.TIMEOUT);
        waits.answers.add(new Answer(200, Map.of(), "", true));
        waits.answers.add(new Answer(400, Map.of(), "{}", true));
        assertThrows(KyoraException.class, () -> kyora.exec().run("sb_a", COMMAND));
        double rejoin = waits.asked.get(1) / 1e9;
        assertTrue(rejoin > 118 && rejoin <= 119.75, "waited " + rejoin);
    }

    /** a stream has no timeout of its own, but an error answer that stalls still ends */
    @Test
    void ofErrorAnswers() {
        Transport transport = new Transport("http://localhost", null, "test", Defaults.TIMEOUT, RetryOptions.NONE, waits);
        assertSeconds(30, transport.errorBound(null, System.nanoTime(), Bound.NONE).left());
        assertSeconds(30, transport.errorBound(Duration.ofMinutes(2), System.nanoTime(), Bound.NONE).left());
        assertSeconds(10, transport.errorBound(Duration.ofSeconds(10), System.nanoTime(), Bound.NONE).left());
        assertSeconds(90, transport.errorBound(null, System.nanoTime(), Bound.after(Duration.ofSeconds(90))).left());
    }

    @Test
    void anExpiredReattachWindowBreaksTheStreamBeforeReadingBufferedFrames() throws Exception {
        Transport transport = new Transport("http://localhost", null, "test", Defaults.TIMEOUT, RetryOptions.NONE, waits);
        waits.answers.add(new Answer(200, Map.of(), "{\"type\":\"ping\",\"from\":\"cloud\"}\n{\"type\":\"exit\",\"code\":0}\n", true));
        Transport.Answer answer = transport.send(Operation.ATTACH_EXEC, Transport.Parts.path("id", "sb_a").and("execId", "ex_a"), Transport.Call.until(Bound.NONE));
        ExecCollector collector = new ExecCollector(10, "ex_a", null, ByteOffsets.START);
        try (ExecReader reader = new ExecReader(transport, answer, collector, Defaults.EXEC_IDLE.toNanos(), Bound.after(0))) {
            assertInstanceOf(ExecReader.Broken.class, reader.next());
        }
    }

    @Test
    void stalledErrorBodiesCostOneTryByKeyOrId() {
        Exec exec = new Exec(new Transport("http://localhost", null, "test", Defaults.TIMEOUT, RetryOptions.NONE, waits, Duration.ofMillis(40)));
        for (String first : List.of("", "{\"type\":\"started\",\"id\":\"ex_a\",\"resumable\":true}\n")) {
            waits.answers.add(new Answer(200, Map.of(), first, true));
            waits.answers.add(new Answer(401, Map.of(), "{", false));
            waits.answers.add(new Answer(200, Map.of(), "{\"type\":\"exit\",\"code\":0}\n", true));
            assertTrue(exec.run("sb_a", COMMAND).succeeded());
        }
        assertEquals(6, waits.asked.size());
    }

    @Test
    void aRedirectDiscardsTheDestinationAndClosesTheBody() {
        waits.answers.add(new Answer(307, Map.of("location", List.of("/private?key=other")), "", false));
        KyoraException error = assertThrows(KyoraException.class, client(Defaults.TIMEOUT)::me);
        assertEquals("bad_response", error.code());
        assertFalse(error.getMessage().contains("private"));
        assertTrue(waits.cancelled);
    }

    @Test
    void pausedDownloadsKeepTheFirstFailure() throws IOException, InterruptedException {
        Kyora kyora = client(Defaults.TIMEOUT);
        for (String first : List.of("network_error", "cancelled", "interrupted", "timeout")) {
            waits.answers.add(new Answer(200, Map.of(), "ab", false));
            CallOptions options = CallOptions.builder().timeout(Duration.ofMillis(200)).build();
            InputStream stream = kyora.storage().objects().getStream("b", "k", options);
            assertEquals('a', stream.read());
            if (first.equals("network_error")) waits.subscriber.onError(new IOException("disconnected"));
            if (first.equals("cancelled")) stream.close();
            Thread.sleep(250);
            if (first.equals("interrupted")) Thread.currentThread().interrupt();
            if (first.equals("timeout")) waits.subscriber.onError(new IOException("late disconnect"));
            RuntimeException failure = assertThrows(RuntimeException.class, stream::read);
            assertEquals(first.equals("interrupted"), Thread.interrupted());
            if (first.equals("cancelled") || first.equals("interrupted")) assertInstanceOf(CancellationException.class, failure);
            else assertEquals(first, assertInstanceOf(KyoraException.class, failure).code());
            stream.close();
            assertSame(failure, assertThrows(RuntimeException.class, stream::read));
        }
    }

    @Test
    void closingEndsAStalledRecoveryErrorBody() throws InterruptedException {
        waits.answers.add(new Answer(200, Map.of(), "", true));
        waits.answers.add(new Answer(503, Map.of(), "{", false));
        ExecStream stream = client(Defaults.TIMEOUT).exec().stream("sb_a", COMMAND);
        CompletableFuture<Boolean> read = CompletableFuture.supplyAsync(stream::hasNext);
        // the first chunk of each answer and the next chunk of the 503
        assertTrue(waits.demand.tryAcquire(3, 5, TimeUnit.SECONDS));
        stream.close();
        ExecutionException failure = assertThrows(ExecutionException.class, () -> read.get(3, TimeUnit.SECONDS));
        assertInstanceOf(CancellationException.class, failure.getCause());
        assertEquals(2, waits.asked.size());
    }

    private record Answer(int status, Map<String, List<String>> headers, String body, boolean ends) {}

    /** answers from a script and records how long each answer would have been waited for; without one it times out at once */
    private static final class Waits extends HttpClient {
        final Deque<Answer> answers = new ArrayDeque<>();
        final List<Long> asked = new ArrayList<>();
        final Semaphore demand = new Semaphore(0);
        HttpResponse.BodySubscriber<?> subscriber;
        boolean cancelled;

        @Override
        public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest request, HttpResponse.BodyHandler<T> handler) {
            Answer answer = answers.poll();
            HttpResponse<T> response = answer == null ? null : respond(request, handler, answer);
            return new CompletableFuture<>() {
                @Override
                public HttpResponse<T> get(long time, TimeUnit unit) throws TimeoutException {
                    asked.add(unit.toNanos(time));
                    if (response == null) throw new TimeoutException();
                    return response;
                }
            };
        }

        private <T> HttpResponse<T> respond(HttpRequest request, HttpResponse.BodyHandler<T> handler, Answer answer) {
            HttpHeaders headers = HttpHeaders.of(answer.headers(), (name, value) -> true);
            HttpResponse.BodySubscriber<T> subscriber = handler.apply(new HttpResponse.ResponseInfo() {
                @Override
                public int statusCode() {
                    return answer.status();
                }

                @Override
                public HttpHeaders headers() {
                    return headers;
                }

                @Override
                public Version version() {
                    return Version.HTTP_1_1;
                }
            });
            this.subscriber = subscriber;
            subscriber.onSubscribe(new Flow.Subscription() {
                @Override
                public void request(long count) {
                    demand.release();
                }

                @Override
                public void cancel() {
                    cancelled = true;
                }
            });
            if (!answer.body().isEmpty()) subscriber.onNext(List.of(ByteBuffer.wrap(answer.body().getBytes(StandardCharsets.UTF_8))));
            if (answer.ends()) subscriber.onComplete();
            T body = subscriber.getBody().toCompletableFuture().join();
            return new HttpResponse<>() {
                @Override
                public int statusCode() {
                    return answer.status();
                }

                @Override
                public HttpRequest request() {
                    return request;
                }

                @Override
                public Optional<HttpResponse<T>> previousResponse() {
                    return Optional.empty();
                }

                @Override
                public HttpHeaders headers() {
                    return headers;
                }

                @Override
                public T body() {
                    return body;
                }

                @Override
                public Optional<javax.net.ssl.SSLSession> sslSession() {
                    return Optional.empty();
                }

                @Override
                public URI uri() {
                    return request.uri();
                }

                @Override
                public Version version() {
                    return Version.HTTP_1_1;
                }
            };
        }

        @Override
        public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest request, HttpResponse.BodyHandler<T> handler, HttpResponse.PushPromiseHandler<T> push) {
            return sendAsync(request, handler);
        }

        @Override
        public <T> HttpResponse<T> send(HttpRequest request, HttpResponse.BodyHandler<T> handler) throws IOException {
            throw new IOException("not used");
        }

        @Override
        public Optional<CookieHandler> cookieHandler() {
            return Optional.empty();
        }

        @Override
        public Optional<Duration> connectTimeout() {
            return Optional.empty();
        }

        @Override
        public Redirect followRedirects() {
            return Redirect.NEVER;
        }

        @Override
        public Optional<ProxySelector> proxy() {
            return Optional.empty();
        }

        @Override
        public SSLContext sslContext() {
            throw new UnsupportedOperationException();
        }

        @Override
        public SSLParameters sslParameters() {
            return new SSLParameters();
        }

        @Override
        public Optional<Authenticator> authenticator() {
            return Optional.empty();
        }

        @Override
        public Version version() {
            return Version.HTTP_1_1;
        }

        @Override
        public Optional<Executor> executor() {
            return Optional.empty();
        }
    }
}
