import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.JsonGenerator;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonToken;
import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CancellationException;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import sh.kyora.sdk.*;
import sh.kyora.sdk.model.*;

/** Speaks the conformance protocol on stdin and stdout, through the SDK's public API only. */
public final class Adapter {
    private interface Method {
        Object run(Kyora kyora, Input in) throws IOException;
    }

    /** an argument Java's types keep from ever reaching the SDK */
    private static final class Untypable extends RuntimeException {
        private static final long serialVersionUID = 1L;

        Untypable(String message) {
            super(message);
        }
    }

    /** what a callback throws when the call is to fail in it */
    private static final class CallbackFailure extends RuntimeException {
        private static final long serialVersionUID = 1L;

        CallbackFailure() {
            super("the output callback failed");
        }
    }

    private static final Map<String, Method> METHODS = new LinkedHashMap<>();
    private static final ScheduledExecutorService TIMER = Executors.newSingleThreadScheduledExecutor(task -> {
        Thread thread = new Thread(task);
        thread.setDaemon(true);
        return thread;
    });

    static {
        METHODS.put("health", (k, in) -> k.health(in.call()));
        METHODS.put("regions", (k, in) -> k.regions(in.call()));
        METHODS.put("me", (k, in) -> k.me(in.call()));
        METHODS.put("usage", (k, in) -> k.usage(in.text("month"), in.call()));
        METHODS.put("setDefaultRegion", (k, in) -> k.setDefaultRegion(in.text("region"), in.call()));
        METHODS.put("call", Adapter::raw);

        METHODS.put("sandboxes.create", (k, in) -> k.sandboxes().create(CreateSandboxRequest.fromMap(in.map("spec")), in.create()));
        METHODS.put("sandboxes.ticket", (k, in) -> placement(k.sandboxes().ticket(in.text("ticket"), in.integer("wait"), in.call())));
        METHODS.put("sandboxes.cancelTicket", (k, in) -> nothing(() -> k.sandboxes().cancelTicket(in.text("ticket"), in.call())));
        METHODS.put("sandboxes.get", (k, in) -> k.sandboxes().get(in.text("id"), in.call()));
        METHODS.put("sandboxes.list", (k, in) -> page(k.sandboxes().list(in.list())));
        METHODS.put("sandboxes.iterate", (k, in) -> k.sandboxes().iterate(in.list()).stream().toList());
        METHODS.put("sandboxes.stats", (k, in) -> k.sandboxes().stats(in.call()));
        METHODS.put("sandboxes.update", (k, in) -> k.sandboxes().update(in.text("id"), UpdateSandboxRequest.fromMap(in.map("change")), in.call()));
        METHODS.put("sandboxes.resolve", (k, in) -> k.sandboxes().resolve(in.text("id"), in.call()));
        METHODS.put("sandboxes.setNetwork", (k, in) -> k.sandboxes().setNetwork(in.text("id"), NetworkUpdateRequest.fromMap(in.map("change")), in.call()));
        METHODS.put("sandboxes.delete", (k, in) -> k.sandboxes().delete(in.text("id"), in.call()));
        METHODS.put("sandboxes.waitUntilRunning", (k, in) -> in.args.get("sandbox") instanceof String id
                ? k.sandboxes().waitUntilRunning(id, in.poll())
                : k.sandboxes().waitUntilRunning(Sandbox.fromMap(in.map("sandbox")), in.poll()));

        METHODS.put("snapshots.create", (k, in) -> k.snapshots().create(in.text("sandbox"), CreateSnapshotRequest.fromMap(in.map("request")), in.snapshot()));
        METHODS.put("snapshots.get", (k, in) -> k.snapshots().get(in.text("id"), in.call()));
        METHODS.put("snapshots.list", (k, in) -> page(k.snapshots().list(in.list())));
        METHODS.put("snapshots.iterate", (k, in) -> k.snapshots().iterate(in.list()).stream().toList());
        METHODS.put("snapshots.delete", (k, in) -> k.snapshots().delete(in.text("id"), in.call()));
        METHODS.put("snapshots.restore", (k, in) -> k.snapshots().restore(in.text("snapshot"), CreateSandboxRequest.fromMap(in.map("spec")), in.restore()));

        METHODS.put("exec.run", (k, in) -> result(k.exec().run(in.text("sandbox"), ExecRequest.fromMap(in.map("request")), in.exec())));
        METHODS.put("exec.attach", (k, in) -> result(k.exec().attach(in.text("sandbox"), in.text("execId"), in.from(), in.exec())));
        METHODS.put("exec.cancel", (k, in) -> k.exec().cancel(in.text("sandbox"), in.text("execId"), in.call()));

        METHODS.put("files.upload", (k, in) -> k.files().upload(in.text("sandbox"), files(in.args.get("files")), in.upload()));
        METHODS.put("files.uploadTar", (k, in) -> data(in.args.get("archive")) instanceof InputStream stream
                ? k.files().uploadTar(in.text("sandbox"), stream, in.upload())
                : k.files().uploadTar(in.text("sandbox"), bytes(in.args.get("archive")), in.upload()));
        METHODS.put("files.downloadTar", (k, in) -> drain(k.files().downloadTar(in.text("sandbox"), in.texts("paths"), in.call())));
        METHODS.put("files.download", (k, in) -> k.files().download(in.text("sandbox"), in.texts("paths"), in.call()).stream().map(Adapter::entry).toList());
        METHODS.put("files.read", (k, in) -> k.files().read(in.text("sandbox"), in.text("path"), in.call()));

        METHODS.put("ports.expose", (k, in) -> k.ports().expose(in.text("sandbox"), in.integer("port"), in.expose()));
        METHODS.put("ports.list", (k, in) -> k.ports().list(in.text("sandbox"), in.call()));
        METHODS.put("ports.held", (k, in) -> k.ports().held(in.call()));
        METHODS.put("ports.unexpose", (k, in) -> nothing(() -> k.ports().unexpose(in.text("sandbox"), in.text("label"), in.call())));
        METHODS.put("ports.release", (k, in) -> nothing(() -> k.ports().release(in.text("label"), in.call())));
        METHODS.put("ports.login", (k, in) -> k.ports().login(in.text("sandbox"), in.text("label"), in.call()));

        METHODS.put("storage.audit", (k, in) -> k.storage().audit(number(in.options.get("limit")), in.call()));
        METHODS.put("storage.buckets.list", (k, in) -> k.storage().buckets().list(in.call()));
        METHODS.put("storage.buckets.create", (k, in) -> k.storage().buckets().create(in.text("name"), (String) in.options.get("region"), in.call()));
        METHODS.put("storage.buckets.get", (k, in) -> k.storage().buckets().get(in.text("name"), in.call()));
        METHODS.put("storage.buckets.delete", (k, in) -> k.storage().buckets().delete(in.text("name"), flag(in.options.getOrDefault("force", false)), in.call()));
        METHODS.put("storage.buckets.cors", (k, in) -> k.storage().buckets().cors(in.text("name"), in.call()));
        METHODS.put("storage.buckets.setCors", (k, in) -> k.storage().buckets().setCors(in.text("name"), in.texts("origins"), in.call()));
        METHODS.put("storage.buckets.clearCors", (k, in) -> k.storage().buckets().clearCors(in.text("name"), in.call()));
        METHODS.put("storage.objects.list", (k, in) -> {
            ObjectPage page = k.storage().objects().list(in.text("bucket"), in.objects());
            return fields("items", page.items(), "nextCursor", page.nextCursor(), "prefixes", page.prefixes());
        });
        METHODS.put("storage.objects.iterate", (k, in) -> k.storage().objects().iterate(in.text("bucket"), in.objects()).stream().toList());
        METHODS.put("storage.objects.get", (k, in) -> k.storage().objects().get(in.text("bucket"), in.text("key"), in.call()));
        METHODS.put("storage.objects.getStream", (k, in) -> drain(k.storage().objects().getStream(in.text("bucket"), in.text("key"), in.call())));
        METHODS.put("storage.objects.head", (k, in) -> {
            ObjectInfo info = k.storage().objects().head(in.text("bucket"), in.text("key"), in.call());
            return fields("size", info.size(), "etag", info.etag(), "contentType", info.contentType(), "lastModified", info.lastModified());
        });
        METHODS.put("storage.objects.put", (k, in) -> {
            Object data = data(in.args.get("data"));
            Objects objects = k.storage().objects();
            if (data instanceof String text) return objects.put(in.text("bucket"), in.text("key"), text, in.put());
            if (data instanceof InputStream stream) return objects.put(in.text("bucket"), in.text("key"), stream, in.put());
            return objects.put(in.text("bucket"), in.text("key"), (byte[]) data, in.put());
        });
        METHODS.put("storage.objects.delete", (k, in) -> nothing(() -> k.storage().objects().delete(in.text("bucket"), in.text("key"), in.call())));
        METHODS.put("storage.objects.presign", (k, in) -> k.storage().objects().presign(in.text("bucket"), PresignRequest.fromMap(in.map("request")), in.call()));
        METHODS.put("storage.keys.list", (k, in) -> k.storage().keys().list(in.call()));
        METHODS.put("storage.keys.create", (k, in) -> k.storage().keys().create(CreateStorageKeyRequest.fromMap(in.map("request")), in.call()));
        METHODS.put("storage.keys.revoke", (k, in) -> k.storage().keys().revoke(in.text("id"), in.call()));

        METHODS.put("domains.create", (k, in) -> k.domains().create(in.text("hostname"), new DomainTarget((String) in.map("target").get("label"), (String) in.map("target").get("page")), in.domain()));
        METHODS.put("domains.list", (k, in) -> k.domains().list(in.call()));
        METHODS.put("domains.get", (k, in) -> k.domains().get(in.text("hostname"), in.call()));
        METHODS.put("domains.delete", (k, in) -> k.domains().delete(in.text("hostname"), in.call()));
        METHODS.put("pages.publish", (k, in) -> k.pages().publish(PublishPageRequest.fromMap(in.map("request")), in.call()));
        METHODS.put("pages.list", (k, in) -> k.pages().list(in.call()));
        METHODS.put("pages.get", (k, in) -> k.pages().get(in.text("name"), in.call()));
        METHODS.put("pages.delete", (k, in) -> k.pages().delete(in.text("name"), in.call()));
        METHODS.put("pages.login", (k, in) -> k.pages().login(in.text("name"), in.call()));

        METHODS.put("tokens.list", (k, in) -> k.tokens().list(in.scope()));
        METHODS.put("tokens.create", (k, in) -> k.tokens().create(CreateTokenRequest.fromMap(in.map("request")), in.scope()));
        METHODS.put("tokens.delete", (k, in) -> nothing(() -> k.tokens().delete(in.text("id"), in.scope())));
        METHODS.put("networks.list", (k, in) -> k.networks().list(in.call()));
        METHODS.put("networks.create", (k, in) -> k.networks().create(CreateNetworkRequest.fromMap(in.map("request")), in.call()));
        METHODS.put("networks.get", (k, in) -> k.networks().get(in.text("id"), in.call()));
        METHODS.put("networks.delete", (k, in) -> nothing(() -> k.networks().delete(in.text("id"), in.call())));

        METHODS.put("secrets.list", (k, in) -> k.secrets().list(in.call()));
        METHODS.put("secrets.get", (k, in) -> k.secrets().get(in.text("id"), in.call()));
        METHODS.put("secrets.create", (k, in) -> k.secrets().create(CreateSecretRequest.fromMap(in.map("request")), in.call()));
        METHODS.put("secrets.rotate", (k, in) -> k.secrets().rotate(in.text("id"), RotateSecretRequest.fromMap(in.map("request")), in.call()));
        METHODS.put("secrets.delete", (k, in) -> nothing(() -> k.secrets().delete(in.text("id"), in.call())));
        METHODS.put("secrets.createBinding", (k, in) -> k.secrets().createBinding(in.text("id"), CreateSecretBindingRequest.fromMap(in.map("request")), in.call()));
        METHODS.put("secrets.updateBinding", (k, in) -> k.secrets().updateBinding(in.text("id"), in.text("binding"), UpdateSecretGrantRequest.fromMap(in.map("change")), in.call()));
        METHODS.put("secrets.deleteBinding", (k, in) -> nothing(() -> k.secrets().deleteBinding(in.text("id"), in.text("binding"), in.call())));
        METHODS.put("secrets.createDelivery", (k, in) -> k.secrets().createDelivery(in.text("id"), CreateSecretDeliveryRequest.fromMap(in.map("request")), in.call()));
        METHODS.put("secrets.updateDelivery", (k, in) -> k.secrets().updateDelivery(in.text("id"), in.text("delivery"), UpdateSecretGrantRequest.fromMap(in.map("change")), in.call()));
        METHODS.put("secrets.deleteDelivery", (k, in) -> nothing(() -> k.secrets().deleteDelivery(in.text("id"), in.text("delivery"), in.call())));
    }

    private Adapter() {}

    /** the arguments and options of one call, as the SDK's own types; callbacks land in events */
    private record Input(Map<String, Object> args, Map<String, Object> options, List<Object> events, boolean failOutput) {
        String text(String name) {
            return (String) args.get(name);
        }

        Integer integer(String name) {
            return number(args.get(name));
        }

        @SuppressWarnings("unchecked")
        List<String> texts(String name) {
            return (List<String>) args.get(name);
        }

        @SuppressWarnings("unchecked")
        Map<String, Object> map(String name) {
            return (Map<String, Object>) args.getOrDefault(name, Map.of());
        }

        <T> void option(String name, Consumer<T> set) {
            @SuppressWarnings("unchecked")
            T value = (T) options.get(name);
            if (value != null) set.accept(value);
        }

        void millis(String name, Consumer<Duration> set) {
            this.<Number>option(name, value -> set.accept(Duration.ofMillis(value.longValue())));
        }

        <B extends WaitOptions.Builder<B>> B wait(B builder) {
            millis("timeoutMs", builder::timeout);
            millis("deadlineMs", value -> builder.deadline(Instant.now().plus(value)));
            return builder;
        }

        <B extends RequestOptions.Builder<B>> B request(B builder) {
            wait(builder);
            option("headers", builder::headers);
            option("retry", value -> builder.retry(retry(value)));
            return builder;
        }

        void event(String type, Object value) {
            events.add(fields("type", type, "value", value));
        }

        CallOptions call() {
            return request(CallOptions.builder()).build();
        }

        CreateOptions create() {
            CreateOptions.Builder builder = request(CreateOptions.builder());
            option("idempotencyKey", builder::idempotencyKey);
            return builder.onQueued(ticket -> event("queued", ticket)).onReplayed(value -> event("replayed", value)).build();
        }

        RestoreOptions restore() {
            RestoreOptions.Builder builder = request(RestoreOptions.builder());
            option("idempotencyKey", builder::idempotencyKey);
            option("wait", builder::waitUntilDone);
            millis("intervalMs", builder::interval);
            return builder.onQueued(ticket -> event("queued", ticket)).onReplayed(value -> event("replayed", value)).onProgress(value -> event("progress", value)).build();
        }

        SnapshotOptions snapshot() {
            SnapshotOptions.Builder builder = request(SnapshotOptions.builder());
            option("wait", builder::waitUntilDone);
            millis("intervalMs", builder::interval);
            return builder.onProgress(value -> event("progress", value)).build();
        }

        PollOptions poll() {
            PollOptions.Builder builder = wait(PollOptions.builder());
            millis("intervalMs", builder::interval);
            return builder.onProgress(value -> event("progress", value)).build();
        }

        ListOptions list() {
            ListOptions.Builder builder = wait(ListOptions.builder());
            option("labels", builder::labels);
            this.<Number>option("limit", value -> builder.limit(value.intValue()));
            option("cursor", builder::cursor);
            return builder.build();
        }

        ObjectListOptions objects() {
            ObjectListOptions.Builder builder = request(ObjectListOptions.builder());
            option("prefix", builder::prefix);
            this.<Number>option("limit", value -> builder.limit(value.intValue()));
            option("cursor", builder::cursor);
            return builder.build();
        }

        ScopeOptions scope() {
            ScopeOptions.Builder builder = request(ScopeOptions.builder());
            option("org", builder::org);
            return builder.build();
        }

        UploadOptions upload() {
            UploadOptions.Builder builder = request(UploadOptions.builder());
            option("dest", builder::dest);
            option("contentType", builder::contentType);
            return builder.build();
        }

        PutOptions put() {
            PutOptions.Builder builder = request(PutOptions.builder());
            option("contentType", builder::contentType);
            return builder.build();
        }

        ExposeOptions expose() {
            ExposeOptions.Builder builder = request(ExposeOptions.builder());
            option("name", builder::name);
            option("public", builder::isPublic);
            option("trusted", builder::trusted);
            return builder.build();
        }

        DomainOptions domain() {
            DomainOptions.Builder builder = request(DomainOptions.builder());
            this.<String>option("dcv", value -> builder.dcv(CreateDomainRequest.Dcv.of(value)));
            return builder.build();
        }

        ExecOptions exec() {
            ExecOptions.Builder builder = wait(ExecOptions.builder());
            this.<Number>option("maxOutputBytes", value -> builder.maxOutputBytes(value.intValue()));
            millis("reattachWindowMs", builder::reattachWindow);
            millis("idleMs", builder::idle);
            option("cancelOnAbort", builder::cancelOnAbort);
            return builder.onOutput(output -> {
                events.add(fields("type", output.stream().name().toLowerCase(Locale.ROOT), "data", output.data()));
                if (failOutput) throw new CallbackFailure();
            }).build();
        }

        ByteOffsets from() {
            if (!(options.get("from") instanceof Map<?, ?> from)) return ByteOffsets.START;
            return new ByteOffsets(((Number) from.get("stdout")).longValue(), ((Number) from.get("stderr")).longValue());
        }
    }

    private static RetryOptions retry(Object value) {
        if (!(value instanceof Map<?, ?> map)) return RetryOptions.NONE;
        RetryOptions.Builder builder = RetryOptions.builder();
        if (map.get("maxAttempts") instanceof Number number) builder.maxAttempts(number.intValue());
        if (map.get("baseDelayMs") instanceof Number number) builder.baseDelay(Duration.ofMillis(number.longValue()));
        if (map.get("maxDelayMs") instanceof Number number) builder.maxDelay(Duration.ofMillis(number.longValue()));
        if (map.get("maxRetryAfterMs") instanceof Number number) builder.maxRetryAfter(Duration.ofMillis(number.longValue()));
        return builder.build();
    }

    private static Integer number(Object value) {
        return value == null ? null : ((Number) value).intValue();
    }

    private static boolean flag(Object value) {
        if (value instanceof Boolean flag) return flag;
        throw new Untypable("not a boolean: " + value);
    }

    /** bytes, a stream of chunks, or a text as it is */
    private static Object data(Object value) {
        if (!(value instanceof Map<?, ?> map)) return value;
        if (map.get("base64") instanceof String text) return Base64.getDecoder().decode(text);
        if (map.get("fill") instanceof Number fill) {
            byte[] out = new byte[((Number) map.get("size")).intValue()];
            Arrays.fill(out, fill.byteValue());
            return out;
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (Object chunk : (List<?>) map.get("chunks")) out.writeBytes(Base64.getDecoder().decode((String) chunk));
        return new ByteArrayInputStream(out.toByteArray());
    }

    private static byte[] bytes(Object value) {
        Object data = data(value);
        return data instanceof String text ? text.getBytes(StandardCharsets.UTF_8) : (byte[]) data;
    }

    private static List<FileInput> files(Object value) {
        List<FileInput> out = new ArrayList<>();
        if (value instanceof Map<?, ?> map) map.forEach((path, data) -> out.add(FileInput.of((String) path, bytes(data))));
        else for (Object item : (List<?>) value) {
            Map<?, ?> file = (Map<?, ?>) item;
            FileInput input = FileInput.of((String) file.get("path"), bytes(file.get("data")));
            out.add(file.get("mode") instanceof Number mode ? input.withMode(mode.intValue()) : input);
        }
        return out;
    }

    private static Object raw(Kyora kyora, Input in) throws IOException {
        Operation operation = Operation.of(in.text("operation"));
        Map<String, Object> input = in.map("input");
        CallInput.Builder builder = CallInput.builder();
        if (input.get("path") instanceof Map<?, ?> path) path.forEach((name, value) -> builder.path((String) name, value));
        if (input.get("query") instanceof Map<?, ?> query) query.forEach((name, value) -> builder.query((String) name, value));
        if (input.get("headers") instanceof Map<?, ?> headers) headers.forEach((name, value) -> builder.header((String) name, (String) value));
        if (input.get("contentType") instanceof String type) builder.contentType(type);
        if (input.containsKey("body")) builder.body(operation.body() == Operation.Body.BINARY ? data(input.get("body")) : input.get("body"));
        try (RawResponse response = kyora.call(operation, builder.build(), in.call())) {
            boolean decoded = !operation.method().equals("HEAD") && (operation.response() == Operation.Response.JSON || operation.response() == Operation.Response.NONE);
            return decoded ? response.json() : fields("status", response.status(), "body", response.body().readAllBytes());
        }
    }

    private static Object nothing(Runnable call) {
        call.run();
        return null;
    }

    private static byte[] drain(InputStream stream) throws IOException {
        try (stream) {
            return stream.readAllBytes();
        }
    }

    private static Object placement(Placement placement) {
        return placement.ticket().isPresent() ? placement.ticket() : placement.sandbox();
    }

    private static Object page(ListPage<?> page) {
        return fields("items", page.items(), "nextCursor", page.nextCursor());
    }

    private static Object entry(TarEntry entry) {
        return fields("name", entry.name(), "type", entry.type().name().toLowerCase(Locale.ROOT), "mode", entry.mode(), "size", entry.size(), "mtime", entry.mtime(), "linkname", entry.linkname(), "data", entry.data());
    }

    private static Object result(ExecResult result) {
        return fields(
                "exitCode", result.exitCode().isPresent() ? result.exitCode().getAsLong() : null, "signal", result.signal().map(signal -> signal.number().isPresent() ? (Object) signal.number().getAsLong() : signal.name()), "timedOut", result.timedOut(), "durationMs", result.durationMs(),
                "stdout", result.stdout(), "stderr", result.stderr(), "truncated", fields("stdout", result.stdoutTruncated(), "stderr", result.stderrTruncated()),
                "execId", result.execId(), "key", result.key());
    }

    private static Map<String, Object> fields(Object... pairs) {
        Map<String, Object> out = new LinkedHashMap<>();
        for (int i = 0; i < pairs.length; i += 2) out.put((String) pairs[i], pairs[i + 1]);
        return out;
    }

    private static Map<String, Object> failure(RuntimeException error) {
        if (error instanceof KyoraException failure) {
            Map<String, Object> out = fields(
                    "code", failure.code(), "class", failure.errorClass().value(), "status", failure.status(), "retryable", failure.retryable(),
                    "retryAfterMs", failure.retryAfter().map(Duration::toMillis), "operation", failure.operation(), "message", failure.getMessage());
            failure.sandboxId().ifPresent(id -> out.put("sandboxId", id));
            if (failure instanceof ExecDetachedException detached) {
                out.put("execId", detached.execId());
                out.put("key", detached.key());
                out.put("offsets", fields("stdout", detached.offsets().stdout(), "stderr", detached.offsets().stderr()));
            }
            return out;
        }
        String code;
        if (error instanceof CancellationException) code = "cancelled";
        else if (error instanceof CallbackFailure) code = "callback_error";
        else if (error instanceof Untypable || (error instanceof IllegalArgumentException && error.getStackTrace()[0].getClassName().startsWith("sh.kyora.sdk."))) code = "caller_error";
        else throw error;
        return fields("code", code, "class", "invalid", "status", 0, "retryable", false, "retryAfterMs", null, "operation", null, "message", String.valueOf(error.getMessage()));
    }

    @SuppressWarnings("unchecked")
    private static Object call(Map<String, Object> request) throws IOException {
        Map<String, Object> client = (Map<String, Object>) request.get("client");
        Input in = new Input((Map<String, Object>) request.get("args"), (Map<String, Object>) request.get("options"), new ArrayList<>(), Boolean.TRUE.equals(request.get("failOutput")));
        Map<String, Object> reply = new LinkedHashMap<>();
        Thread caller = Thread.currentThread();
        Runnable stop = () -> {};
        try {
            Kyora.Builder builder = Kyora.builder().baseUrl((String) client.get("baseUrl"));
            if (client.get("token") instanceof String token) builder.token(token);
            if (client.get("region") instanceof String region) builder.region(region);
            if (client.get("userAgent") instanceof String agent) builder.userAgent(agent);
            if (client.get("timeoutMs") instanceof Number timeout) builder.timeout(Duration.ofMillis(timeout.longValue()));
            if (client.containsKey("retry")) builder.retry(retry(client.get("retry")));
            Kyora kyora = builder.build();
            if (Boolean.TRUE.equals(request.get("inspect"))) reply.put("inspection", kyora.toString());
            Method method = METHODS.get((String) request.get("method"));
            if (in.options.get("cancelAfterMs") instanceof Number after) {
                if (after.longValue() == 0) caller.interrupt();
                else {
                    var timer = TIMER.schedule(caller::interrupt, after.longValue(), TimeUnit.MILLISECONDS);
                    stop = () -> timer.cancel(false);
                }
            }
            reply.put("result", method.run(kyora, in));
        } catch (RuntimeException error) {
            reply.put("error", failure(error));
        } finally {
            stop.run();
            Thread.interrupted();
        }
        reply.put("events", in.events);
        return reply;
    }

    private static Object describe() {
        RetryOptions retry = RetryOptions.DEFAULT;
        return fields("methods", new ArrayList<>(METHODS.keySet()), "defaults", fields(
                "baseUrl", Kyora.builder().token("describe").build().baseUrl(),
                "timeoutMs", Defaults.TIMEOUT.toMillis(),
                "retry", fields("maxAttempts", retry.maxAttempts(), "baseDelayMs", retry.baseDelay().toMillis(), "maxDelayMs", retry.maxDelay().toMillis(), "maxRetryAfterMs", retry.maxRetryAfter().toMillis()),
                "timeouts", fields(
                        "createMs", Defaults.CREATE_TIMEOUT.toMillis(), "queueGraceMs", Defaults.QUEUE_GRACE.toMillis(), "pollMs", Defaults.POLL_TIMEOUT.toMillis(),
                        "transferMs", Defaults.TRANSFER_TIMEOUT.toMillis(), "streamMs", null, "execStartMs", Defaults.EXEC_START_TIMEOUT.toMillis(),
                        "execAttachMs", Defaults.EXEC_ATTACH_TIMEOUT.toMillis(), "execIdleMs", Defaults.EXEC_IDLE.toMillis(), "reattachWindowMs", Defaults.REATTACH_WINDOW.toMillis())));
    }

    private static void write(JsonGenerator out, Object value) throws IOException {
        if (value instanceof Optional<?> optional) write(out, optional.orElse(null));
        else if (value instanceof KyoraModel model) write(out, model.toMap());
        else if (value instanceof byte[] bytes) write(out, Map.of("base64", Base64.getEncoder().encodeToString(bytes)));
        else if (value instanceof Map<?, ?> map) {
            out.writeStartObject();
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                out.writeFieldName((String) entry.getKey());
                write(out, entry.getValue());
            }
            out.writeEndObject();
        } else if (value instanceof Iterable<?> items) {
            out.writeStartArray();
            for (Object item : items) write(out, item);
            out.writeEndArray();
        } else if (value == null) out.writeNull();
        else if (value instanceof Boolean flag) out.writeBoolean(flag);
        else if (value instanceof Double number) out.writeNumber(number);
        else if (value instanceof Number number) out.writeNumber(number.toString());
        else out.writeString((String) value);
    }

    private static Object read(JsonParser in, JsonToken token) throws IOException {
        if (token == JsonToken.START_OBJECT) {
            Map<String, Object> out = new LinkedHashMap<>();
            while (in.nextToken() != JsonToken.END_OBJECT) {
                String name = in.currentName();
                out.put(name, read(in, in.nextToken()));
            }
            return out;
        }
        if (token == JsonToken.START_ARRAY) {
            List<Object> out = new ArrayList<>();
            for (JsonToken item = in.nextToken(); item != JsonToken.END_ARRAY; item = in.nextToken()) out.add(read(in, item));
            return out;
        }
        return switch (token) {
            case VALUE_NULL -> null;
            case VALUE_TRUE -> true;
            case VALUE_FALSE -> false;
            case VALUE_NUMBER_INT, VALUE_NUMBER_FLOAT -> in.getNumberValue();
            default -> in.getText();
        };
    }

    @SuppressWarnings("unchecked")
    public static void main(String[] args) throws IOException {
        JsonFactory json = new JsonFactory();
        BufferedReader stdin = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        PrintStream stdout = new PrintStream(System.out, true, StandardCharsets.UTF_8);
        for (String line = stdin.readLine(); line != null; line = stdin.readLine()) {
            Map<String, Object> request;
            try (JsonParser parser = json.createParser(line)) {
                request = (Map<String, Object>) read(parser, parser.nextToken());
            }
            Object op = request.get("op");
            StringWriter text = new StringWriter();
            try (JsonGenerator out = json.createGenerator(text)) {
                write(out, "describe".equals(op) ? describe() : "shutdown".equals(op) ? Map.of("ok", true) : call(request));
            }
            stdout.println(text);
            if ("shutdown".equals(op)) return;
        }
    }
}
