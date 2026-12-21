package sh.kyora.sdk;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.InputStream;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import sh.kyora.sdk.model.ExecRequest;

@Timeout(30)
class ClientTest {
    private static final String TOKEN = "kyora_sample";
    private static final ExecRequest REQUEST = ExecRequest.builder().cmd("sleep", "60").build();

    private final BlockingQueue<String> requests = new LinkedBlockingQueue<>();
    private HttpServer server;
    private Kyora kyora;

    /** an exec that prints once and then runs on, and everything else a refusal that echoes the token */
    @BeforeEach
    void start() throws IOException {
        server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.setExecutor(Executors.newCachedThreadPool(task -> {
            Thread thread = new Thread(task);
            thread.setDaemon(true);
            return thread;
        }));
        server.createContext("/", exchange -> {
            String path = exchange.getRequestURI().getPath();
            requests.add(path);
            exchange.getRequestBody().readAllBytes();
            if (path.endsWith("/exec")) {
                exchange.sendResponseHeaders(200, 0);
                exchange.getResponseBody().write("{\"type\":\"started\",\"id\":\"ex_a\",\"resumable\":true}\n{\"type\":\"stdout\",\"data\":\"hi\"}\n".getBytes(StandardCharsets.UTF_8));
                exchange.getResponseBody().flush();
                return;
            }
            boolean cancel = path.endsWith("/cancel");
            byte[] body = (cancel ? "{\"cancelled\":true}" : "{\"error\":\"bad_request\",\"message\":\"no " + TOKEN + "\",\"seen\":[\"" + TOKEN + "\"]}").getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(cancel ? 200 : 400, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        kyora = client("http://127.0.0.1:" + server.getAddress().getPort());
    }

    @AfterEach
    void stop() {
        server.stop(0);
    }

    private static Kyora client(String baseUrl) {
        return Kyora.builder().baseUrl(baseUrl).token(TOKEN).retry(RetryOptions.NONE).build();
    }

    private static String trace(Throwable error) {
        StringWriter out = new StringWriter();
        error.printStackTrace(new PrintWriter(out));
        return out.toString();
    }

    @Test
    void keepsTheTokenOutOfErrorsAndDebugOutput() {
        assertFalse(kyora.toString().contains(TOKEN));
        KyoraException refused = assertThrows(KyoraException.class, kyora::me);
        assertFalse(trace(refused).contains(TOKEN));
        assertEquals(List.of("[token]"), refused.body().get("seen"));
        IllegalArgumentException invalid = assertThrows(IllegalArgumentException.class, () -> Kyora.builder().token(TOKEN + "\n").build());
        assertFalse(trace(invalid).contains(TOKEN));
        KyoraException unreachable = assertThrows(KyoraException.class, () -> client("http://" + TOKEN.replace('_', '-') + ".invalid").me());
        assertEquals("network_error", unreachable.code());
    }

    @Test
    void refusesAnHttpClientThatFollowsRedirects() {
        HttpClient following = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.ALWAYS).build();
        assertThrows(IllegalArgumentException.class, () -> Kyora.builder().httpClient(following).build());
    }

    @Test
    void closingAnExecStreamStopsTheCommand() throws InterruptedException {
        try (ExecStream stream = kyora.exec().stream("sb_a", REQUEST)) {
            assertEquals("hi", stream.next().text());
        }
        assertEquals("/v1/sandboxes/sb_a/exec", requests.poll(5, TimeUnit.SECONDS));
        assertEquals("/v1/sandboxes/sb_a/execs/ex_a/cancel", requests.poll(5, TimeUnit.SECONDS));
    }

    @Test
    void detachingAnExecStreamLeavesTheCommandRunning() throws InterruptedException {
        try (ExecStream stream = kyora.exec().stream("sb_a", REQUEST)) {
            stream.next();
            stream.detach();
        }
        assertEquals("/v1/sandboxes/sb_a/exec", requests.poll(5, TimeUnit.SECONDS));
        assertTrue(requests.poll(300, TimeUnit.MILLISECONDS) == null);
    }

    @Test
    void closingFromAnotherThreadEndsTheRead() {
        ExecStream stream = kyora.exec().stream("sb_a", REQUEST);
        stream.next();
        CompletableFuture<Void> closing = CompletableFuture.runAsync(stream::close, CompletableFuture.delayedExecutor(200, TimeUnit.MILLISECONDS));
        assertThrows(CancellationException.class, stream::hasNext);
        assertDoesNotThrow(closing::join);
    }

    @Test
    void cancellingAFutureInterruptsTheCall() throws InterruptedException {
        CompletableFuture<ExecResult> future = kyora.async(k -> k.exec().run("sb_a", REQUEST, ExecOptions.builder().onOutput(output -> requests.add(output.text())).build()));
        assertEquals("/v1/sandboxes/sb_a/exec", requests.poll(5, TimeUnit.SECONDS));
        assertEquals("hi", requests.poll(5, TimeUnit.SECONDS));
        assertTrue(future.cancel(true));
        assertEquals("/v1/sandboxes/sb_a/execs/ex_a/cancel", requests.poll(5, TimeUnit.SECONDS));
    }

    @Test
    void cancelFalseLeavesARunningCallAlone() throws Exception {
        CompletableFuture<Void> release = new CompletableFuture<>();
        CompletableFuture<Boolean> interrupted = new CompletableFuture<>();
        CompletableFuture<Void> future = kyora.async(k -> {
            requests.add("running");
            release.join();
            interrupted.complete(Thread.currentThread().isInterrupted());
            return null;
        });
        try {
            assertEquals("running", requests.poll(5, TimeUnit.SECONDS));
            assertTrue(future.cancel(false));
        } finally {
            release.complete(null);
        }
        assertFalse(interrupted.get(5, TimeUnit.SECONDS));
    }

    @Test
    void aFutureFailsWithTheCallsOwnError() {
        Throwable error = kyora.async(Kyora::me).handle((me, failure) -> failure).join();
        assertEquals("bad_request", assertInstanceOf(KyoraException.class, error).code());
    }

    @Test
    void aStreamOrErrorBodyThatBreaksIsATypedError() throws IOException {
        try (ServerSocket socket = new ServerSocket(0, 50, InetAddress.getLoopbackAddress())) {
            Kyora client = client("http://127.0.0.1:" + socket.getLocalPort());
            breakAfter(socket, "HTTP/1.1 200 OK\r\ncontent-length: 50\r\n\r\nhalf");
            try (InputStream stream = client.files().downloadTar("sb_a", List.of("/work"))) {
                assertEquals("network_error", assertThrows(KyoraException.class, stream::readAllBytes).code());
                assertThrows(KyoraException.class, stream::read);
            }
            breakAfter(socket, "HTTP/1.1 503 Busy\r\ncontent-length: 50\r\n\r\n{\"error\"");
            KyoraException refused = assertThrows(KyoraException.class, client::me);
            assertEquals("http_503", refused.code());
            assertEquals("getMe: HTTP 503", refused.getMessage());
            assertEquals(ErrorClass.TRANSIENT, refused.errorClass());
        }
    }

    private static void breakAfter(ServerSocket server, String answer) {
        Thread thread = new Thread(() -> {
            try (Socket socket = server.accept()) {
                socket.getInputStream().read(new byte[8192]);
                socket.getOutputStream().write(answer.getBytes(StandardCharsets.US_ASCII));
            } catch (IOException closed) {
                // the test is over
            }
        });
        thread.setDaemon(true);
        thread.start();
    }

    /** the JDK resends a GET by itself when a pooled connection dies unanswered; it must not do so for a write */
    @Test
    void sendsAWriteOncePerTry() throws IOException {
        AtomicInteger received = new AtomicInteger();
        try (ServerSocket socket = new ServerSocket(0, 50, InetAddress.getLoopbackAddress())) {
            Thread thread = new Thread(() -> serveOncePerConnection(socket, received));
            thread.setDaemon(true);
            thread.start();
            Kyora client = client("http://127.0.0.1:" + socket.getLocalPort());
            assertTrue(client.health().ok());
            assertEquals("network_error", assertThrows(KyoraException.class, () -> client.sandboxes().delete("sb_a", CallOptions.builder().timeout(Duration.ofSeconds(5)).build())).code());
            assertEquals(2, received.get());
        }
    }

    /** answers the first request it ever gets and hangs up on every later one */
    private static void serveOncePerConnection(ServerSocket server, AtomicInteger received) {
        try {
            while (true) {
                Socket socket = server.accept();
                byte[] buffer = new byte[8192];
                while (socket.getInputStream().read(buffer) > 0) {
                    if (received.incrementAndGet() > 1) break;
                    socket.getOutputStream().write("HTTP/1.1 200 OK\r\ncontent-length: 11\r\n\r\n{\"ok\":true}".getBytes(StandardCharsets.US_ASCII));
                }
                socket.close();
            }
        } catch (IOException closed) {
            // the test is over
        }
    }
}
