package sh.kyora.sdk;

import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpRequest.BodyPublisher;
import java.net.http.HttpRequest.BodyPublishers;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.DateTimeException;
import java.time.Duration;
import java.time.Instant;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/** Sends operations: headers, retries, deadlines and errors. */
final class Transport {
    private static final Pattern PARAMETER = Pattern.compile("\\{([A-Za-z0-9_]+)\\}");
    private static final Pattern TOKEN = Pattern.compile("[\\x21-\\x7e]+");
    private static final Set<String> REPEATABLE = Set.of("GET", "HEAD", "PUT", "DELETE", "PATCH");

    final String baseUrl;
    private final String token;
    private final String userAgent;
    private final Duration timeout;
    private final RetryOptions retry;
    private final HttpClient http;

    Transport(String baseUrl, String token, String userAgent, Duration timeout, RetryOptions retry, HttpClient http) {
        if (token != null && !TOKEN.matcher(token).matches()) {
            throw new IllegalArgumentException("the kyora token has characters an HTTP header can't carry (spaces, line breaks or non-ASCII)");
        }
        this.baseUrl = baseUrl;
        this.token = token;
        this.userAgent = userAgent;
        this.timeout = timeout;
        this.retry = retry;
        this.http = http;
    }

    Duration timeout() {
        return timeout;
    }

    String describeToken() {
        return token == null ? "none" : "[token]";
    }

    /** a text with the token taken out */
    String redact(String text) {
        return token == null || text == null ? text : text.replace(token, "[token]");
    }

    private Object redactAll(Object value) {
        if (token == null) return value;
        if (value instanceof String text) return redact(text);
        if (value instanceof List<?> items) return items.stream().map(this::redactAll).collect(Collectors.toCollection(ArrayList::new));
        if (value instanceof Map<?, ?> map) {
            Map<String, Object> out = new LinkedHashMap<>();
            map.forEach((key, item) -> out.put(redact((String) key), redactAll(item)));
            return out;
        }
        return value;
    }

    /** what a request carries besides its operation */
    static final class Parts {
        final Map<String, Object> path = new LinkedHashMap<>();
        final Map<String, Object> query = new LinkedHashMap<>();
        Object body;
        String contentType;
        String idempotencyKey;
        boolean keyed;
        boolean acceptMissing;
        Duration headersTimeout;

        static Parts none() {
            return new Parts();
        }

        static Parts path(String name, Object value) {
            return new Parts().and(name, value);
        }

        static Parts body(Object body) {
            return new Parts().with(body);
        }

        Parts and(String name, Object value) {
            path.put(name, value);
            return this;
        }

        Parts query(String name, Object value) {
            if (value != null) query.put(name, value);
            return this;
        }

        Parts with(Object value) {
            body = value;
            return this;
        }

        Parts contentType(String value) {
            contentType = value;
            return this;
        }

        Parts headersTimeout(Duration value) {
            headersTimeout = value;
            return this;
        }
    }

    /** a slice of bytes to send */
    record Slice(byte[] data, int offset, int length) {}

    /** the bounds, headers and retries of one call */
    record Call(Duration timeout, Bound deadline, Map<String, String> headers, RetryOptions retry) {
        static Call of(WaitOptions options) {
            RequestOptions request = options instanceof RequestOptions value ? value : null;
            return new Call(options.timeout, Bound.at(options.deadline), request == null ? Map.of() : request.headers, request == null ? null : request.retry);
        }

        static Call until(Bound deadline) {
            return new Call(null, deadline, Map.of(), null);
        }

        Call within(Duration timeout, Bound deadline) {
            return new Call(timeout, deadline, headers, retry);
        }

        Call retry(RetryOptions value) {
            return new Call(timeout, deadline, headers, value);
        }
    }

    record Answer(int status, HttpHeaders headers, Chunks body, Bound until) {
        byte[] bytes() throws IOException, InterruptedException, TimeoutException {
            return body.all(until);
        }

        String header(String name) {
            return headers.firstValue(name).orElse(null);
        }
    }

    interface Reader<T> {
        T read(Answer answer, int attempt) throws IOException, InterruptedException, TimeoutException;
    }

    /** the Idempotency-Key a caller gave, as an option or as a header in any casing */
    static String callerKey(Operation operation, String idempotencyKey, Map<String, String> headers) {
        Set<String> keys = new LinkedHashSet<>();
        headers.forEach((name, value) -> {
            if (name.equalsIgnoreCase("idempotency-key") && !value.isEmpty()) keys.add(value);
        });
        if (idempotencyKey != null && !idempotencyKey.isEmpty()) keys.add(idempotencyKey);
        if (keys.size() > 1) throw new IllegalArgumentException(operation.id() + ": two different idempotency keys, " + String.join(" and ", keys));
        return keys.isEmpty() ? null : keys.iterator().next();
    }

    static String randomKey() {
        return "sdk-" + UUID.randomUUID();
    }

    private static String encode(String text) {
        return URLEncoder.encode(text, StandardCharsets.UTF_8).replace("+", "%20");
    }

    private URI uri(Operation operation, Parts parts) {
        Matcher matcher = PARAMETER.matcher(operation.path());
        StringBuilder url = new StringBuilder(baseUrl);
        int end = 0;
        while (matcher.find()) {
            String name = matcher.group(1);
            Object given = parts.path.get(name);
            String value = given == null ? "" : given.toString();
            if (value.isEmpty()) throw KyoraException.invalidRequest(operation, name + " is required");
            // an object key takes the rest of the path, its slashes included
            String[] segments = name.equals("objectKey") ? value.split("/", -1) : new String[] {value};
            for (int i = 0; i < segments.length; i++) {
                if (segments[i].equals(".") || segments[i].equals("..")) throw KyoraException.invalidRequest(operation, name + " may not have \".\" or \"..\" segments");
                segments[i] = encode(segments[i]);
            }
            url.append(operation.path(), end, matcher.start()).append(String.join("/", segments));
            end = matcher.end();
        }
        url.append(operation.path(), end, operation.path().length());
        List<String> query = new ArrayList<>();
        parts.query.forEach((name, value) -> {
            if (value instanceof Iterable<?> items) items.forEach(item -> query.add(encode(name) + "=" + encode(String.valueOf(item))));
            else if (value != null) query.add(encode(name) + "=" + encode(value.toString()));
        });
        if (!query.isEmpty()) url.append('?').append(String.join("&", query));
        return URI.create(url.toString());
    }

    /** a call whose answer is JSON, null without a body */
    Object json(Operation operation, Parts parts, Call call) {
        return request(operation, parts, call, (answer, attempt) -> readJson(operation, answer));
    }

    /** a call whose answer is one model, or what `model` takes from it */
    <T> T json(Operation operation, Parts parts, Call call, Function<Map<String, ?>, T> model) {
        return request(operation, parts, call, (answer, attempt) -> model(operation, answer.status(), readJson(operation, answer), model));
    }

    @SuppressWarnings("unchecked")
    static <T> T model(Operation operation, int status, Object value, Function<Map<String, ?>, T> model) {
        if (!(value instanceof Map<?, ?>)) throw KyoraException.of(operation, "bad_response", status, "the answer is not a JSON object");
        try {
            return model.apply((Map<String, ?>) value);
        } catch (KyoraException malformed) {
            throw KyoraException.of(operation, "bad_response", status, malformed.getMessage());
        }
    }

    static Object readJson(Operation operation, Answer answer) throws IOException, InterruptedException, TimeoutException {
        if (answer.status() == 204) return null;
        byte[] text = answer.bytes();
        if (text.length == 0) return null;
        try {
            return Json.parse(text);
        } catch (IOException error) {
            throw KyoraException.of(operation, "bad_response", answer.status(), "the answer is not JSON");
        }
    }

    /** a DELETE that is false when the thing was already gone, unless an earlier try of this call may have deleted it */
    boolean deleted(Operation operation, Parts parts, Call call) {
        parts.acceptMissing = true;
        return request(operation, parts, call, (answer, attempt) -> answer.status() != 404 || attempt > 1);
    }

    /** a call whose body the caller reads itself, bounded by the call's deadline */
    Answer send(Operation operation, Parts parts, Call call) {
        return request(operation, parts, call, null);
    }

    InputStream stream(Operation operation, Parts parts, Call call) {
        return new BodyStream(this, operation, send(operation, parts, call));
    }

    /**
     * One call, repeated while its error is retryable and the request is safe to repeat: a read, a
     * PUT, PATCH or DELETE, a request carrying a key, or one kyora refused outright with a 429.
     */
    <T> T request(Operation operation, Parts parts, Call call, Reader<T> reader) {
        Duration limit = call.timeout() != null ? call.timeout() : operation.streams() ? null : timeout;
        Bound until = Bound.after(limit).and(call.deadline());
        RetryOptions policy = call.retry() == null ? retry : call.retry().over(retry);
        Map<String, String> headers = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
        headers.put("user-agent", userAgent);
        headers.putAll(call.headers());
        boolean keyed = parts.keyed;
        if (operation.takesIdempotencyKey()) {
            String key = callerKey(operation, parts.idempotencyKey, call.headers());
            headers.put("idempotency-key", key != null ? key : randomKey());
            keyed = true;
        }
        boolean repeatable = keyed || REPEATABLE.contains(operation.method());
        try {
            for (int attempt = 1; ; attempt++) {
                KyoraException error;
                try {
                    long sent = System.nanoTime();
                    Answer answer = once(operation, parts, headers, until);
                    boolean kept = false;
                    try {
                        if (answer.status() < 300 || (parts.acceptMissing && answer.status() == 404)) {
                            if (reader != null) return reader.read(answer, attempt);
                            kept = true;
                            @SuppressWarnings("unchecked")
                            T open = (T) answer;
                            return open;
                        }
                        error = failure(operation, answer, errorBound(operation, parts, sent, until));
                    } finally {
                        if (!kept) answer.body().close();
                    }
                } catch (TimeoutException expired) {
                    error = KyoraException.timeout(operation.id());
                } catch (IOException broken) {
                    error = network(operation, "the answer broke off", broken);
                } catch (KyoraException thrown) {
                    error = thrown;
                }
                if (policy == RetryOptions.NONE || attempt >= policy.maxAttempts() || !error.retryable() || error.is("timeout")) throw error;
                if (parts.body instanceof InputStream || !(repeatable || error.status() == 429)) throw error;
                long wait = error.retryAfterMs() != null ? error.retryAfterMs() : policy.backoffMs(attempt);
                if (wait > policy.maxRetryAfter().toMillis() || !until.allows(wait)) throw error;
                pause(wait);
            }
        } catch (InterruptedException interrupted) {
            throw cancelled(operation.id());
        }
    }

    /** how long an error body may take: a stream has no bound of its own, so it gets that of its headers, else the client's timeout */
    private Bound errorBound(Operation operation, Parts parts, long sent, Bound until) {
        if (parts.headersTimeout != null) return new Bound(sent + parts.headersTimeout.toNanos(), true).and(until);
        return operation.streams() ? Bound.after(timeout).and(until) : until;
    }

    static void pause(long ms) throws InterruptedException {
        if (Thread.interrupted()) throw new InterruptedException();
        TimeUnit.MILLISECONDS.sleep(ms);
    }

    /** the exception of an interrupted call; the thread stays interrupted */
    static CancellationException cancelled(String operation) {
        Thread.currentThread().interrupt();
        return new CancellationException(operation + ": the call was interrupted");
    }

    private Answer once(Operation operation, Parts parts, Map<String, String> headers, Bound until) throws InterruptedException, TimeoutException {
        HttpRequest.Builder request = HttpRequest.newBuilder(uri(operation, parts));
        // the JDK offers an h2c upgrade on plain http, which proxies and simple servers trip over
        request.version(baseUrl.startsWith("https:") ? HttpClient.Version.HTTP_2 : HttpClient.Version.HTTP_1_1);
        Map<String, String> all = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
        all.putAll(headers);
        if (token != null) all.put("authorization", "Bearer " + token);
        request.method(operation.method(), publisher(operation, parts, all));
        all.forEach(request::setHeader);
        if (Thread.interrupted()) throw new InterruptedException();
        if (until.expired()) throw new TimeoutException();
        CompletableFuture<HttpResponse<Chunks>> pending = http.sendAsync(request.build(), info -> new Chunks());
        HttpResponse<Chunks> response;
        try {
            response = pending.get(Bound.after(parts.headersTimeout).and(until).left(), TimeUnit.NANOSECONDS);
        } catch (InterruptedException | TimeoutException stopped) {
            pending.whenComplete((late, error) -> {
                if (late != null) late.body().close();
            });
            pending.cancel(true);
            throw stopped;
        } catch (ExecutionException error) {
            throw network(operation, "can't reach " + baseUrl, error.getCause());
        }
        int status = response.statusCode();
        if (status >= 300 && status < 400) {
            response.body().close();
            String location = response.headers().firstValue("location").orElse("?");
            throw KyoraException.of(operation, "bad_response", status, redact(baseUrl + " redirected to " + location + "; check baseUrl"));
        }
        return new Answer(status, response.headers(), response.body(), until);
    }

    private static BodyPublisher publisher(Operation operation, Parts parts, Map<String, String> headers) {
        Object body = parts.body;
        if (body == null || operation.body() == Operation.Body.NONE) return BodyPublishers.noBody();
        if (operation.body() == Operation.Body.JSON) {
            headers.put("content-type", "application/json");
            return BodyPublishers.ofByteArray(Json.write(body));
        }
        headers.put("content-type", parts.contentType != null ? parts.contentType : operation.contentType());
        if (body instanceof byte[] bytes) return BodyPublishers.ofByteArray(bytes);
        if (body instanceof Slice slice) return BodyPublishers.ofByteArray(slice.data(), slice.offset(), slice.length());
        if (body instanceof String text) return BodyPublishers.ofString(text);
        if (body instanceof InputStream stream) return BodyPublishers.ofInputStream(() -> stream);
        throw new IllegalArgumentException(operation.id() + ": the body must be a byte[], a String or an InputStream");
    }

    KyoraException network(Operation operation, String what, Throwable error) {
        Throwable cause = sanitize(error, 3);
        return new KyoraException.Details("network_error", 0, operation.id() + ": " + redact(what) + " (" + describe(error) + ")").operation(operation.id()).cause(cause).build();
    }

    String describe(Throwable error) {
        return redact(error.getMessage() != null ? error.getMessage() : error.getClass().getSimpleName());
    }

    /** a copy of an error that is safe to keep: its name, redacted message and stack, and a few causes */
    private Throwable sanitize(Throwable error, int depth) {
        if (error == null || depth == 0) return null;
        IOException copy = new IOException(error.getClass().getName() + ": " + describe(error), sanitize(error.getCause(), depth - 1));
        copy.setStackTrace(error.getStackTrace());
        return copy;
    }

    @SuppressWarnings("unchecked")
    private KyoraException failure(Operation operation, Answer answer, Bound until) throws InterruptedException, TimeoutException {
        byte[] bytes;
        try {
            bytes = answer.body().all(until);
        } catch (IOException broken) {
            // the status is known and says enough
            bytes = new byte[0];
        }
        Map<String, Object> body = null;
        try {
            if (redactAll(Json.parse(bytes)) instanceof Map<?, ?> map) body = (Map<String, Object>) map;
        } catch (IOException notJson) {
            // a gateway's page: its status says what is known
        }
        Map<String, Object> fields = body == null ? Map.of() : body;
        int status = answer.status();
        String code = fields.get("error") instanceof String text && !text.isEmpty() ? text : "http_" + status;
        String raw = redact(new String(bytes, StandardCharsets.UTF_8).strip());
        String message = "HTTP " + status;
        if (fields.get("message") instanceof String text && !text.isEmpty()) message = text;
        else if (!raw.isEmpty() && !raw.startsWith("<")) message = raw.substring(0, Math.min(200, raw.length()));
        KyoraException.Details details = new KyoraException.Details(code, status, operation.id() + ": " + message).operation(operation.id()).body(body);
        if (fields.get("retryAfterMs") instanceof Number after && after.doubleValue() >= 0) details.retryAfterMs(Math.round(after.doubleValue()));
        else details.retryAfterMs(parseRetryAfter(answer.header("retry-after"), Instant.now()));
        if (fields.get("retryable") instanceof Boolean retryable) {
            details.retryable(retryable);
            // a refusal the answer itself calls final is a limit, not something to wait out
            if (!retryable && KyoraException.classify(code, status) == ErrorClass.TRANSIENT) details.errorClass(ErrorClass.LIMIT);
        }
        return details.build();
    }

    /** Retry-After in milliseconds, from delay-seconds or an HTTP date; null when it is neither */
    static Long parseRetryAfter(String header, Instant now) {
        if (header == null || header.isBlank()) return null;
        String text = header.strip();
        if (text.matches("[0-9]{1,15}(\\.[0-9]{1,9})?")) return Math.round(Double.parseDouble(text) * 1000);
        try {
            return Math.max(0, Duration.between(now, ZonedDateTime.parse(text, DateTimeFormatter.RFC_1123_DATE_TIME)).toMillis());
        } catch (DateTimeException error) {
            return null;
        }
    }

    /** a keyed create's Idempotent-Replayed; empty when kyora doesn't say */
    static Optional<Boolean> replayed(Answer answer) {
        String value = answer.header("idempotent-replayed");
        if (value == null) return Optional.empty();
        return switch (value.strip().toLowerCase(java.util.Locale.ROOT)) {
            case "true" -> Optional.of(true);
            case "false" -> Optional.of(false);
            default -> Optional.empty();
        };
    }
}
