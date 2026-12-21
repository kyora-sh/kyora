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
import java.util.Base64;
import java.util.Collections;
import java.util.HexFormat;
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

/** Sends operations: headers, retries, deadlines and errors. */
final class Transport {
    private static final Pattern PARAMETER = Pattern.compile("\\{([A-Za-z0-9_]+)\\}");
    private static final Pattern TOKEN = Pattern.compile("[\\x21-\\x7e]+");
    private static final Pattern ESCAPE = Pattern.compile("(?:%|\\\\x)([0-9a-fA-F]{2})|\\\\u([0-9a-fA-F]{4})|\\\\([\"'\\\\/])");
    private static final Set<String> REPEATABLE = Set.of("GET", "HEAD", "PUT", "DELETE", "PATCH");

    /** more of an error answer than any error says */
    private static final int MAX_ERROR_BYTES = 1024 * 1024;
    private static final int MAX_JSON_BYTES = 64 * 1024 * 1024;

    final String baseUrl;
    private final String token;
    private final List<String> tokenForms;
    private final String userAgent;
    private final Duration timeout;
    private final Duration errorBodyTimeout;
    private final RetryOptions retry;
    private final HttpClient http;

    Transport(String baseUrl, String token, String userAgent, Duration timeout, RetryOptions retry, HttpClient http) {
        this(baseUrl, token, userAgent, timeout, retry, http, Defaults.ERROR_BODY_TIMEOUT);
    }

    Transport(String baseUrl, String token, String userAgent, Duration timeout, RetryOptions retry, HttpClient http, Duration errorBodyTimeout) {
        if (token != null && !TOKEN.matcher(token).matches()) {
            throw new IllegalArgumentException("the kyora token has characters an HTTP header can't carry (spaces, line breaks or non-ASCII)");
        }
        this.baseUrl = baseUrl;
        this.token = token;
        tokenForms = token == null ? List.of() : tokenForms(token);
        this.userAgent = userAgent;
        this.timeout = timeout;
        this.errorBodyTimeout = errorBodyTimeout;
        this.retry = retry;
        this.http = http;
    }

    Duration timeout() {
        return timeout;
    }

    String describeToken() {
        return token == null ? "none" : "[token]";
    }

    private static List<String> tokenForms(String token) {
        byte[] bytes = token.getBytes(StandardCharsets.US_ASCII);
        return List.of(token, Base64.getEncoder().withoutPadding().encodeToString(bytes),
                Base64.getUrlEncoder().withoutPadding().encodeToString(bytes), HexFormat.of().formatHex(bytes), HexFormat.of().withUpperCase().formatHex(bytes));
    }

    /** check escaped echoes too, without decoding unrelated parts of the diagnostic for display */
    String redact(String text) {
        if (token == null || text == null) return text;
        for (String form : tokenForms) text = text.replace(form, "[token]");
        String check = text;
        for (int depth = 0; depth < 2 && (check.indexOf('%') >= 0 || check.indexOf('\\') >= 0); depth++) {
            check = ESCAPE.matcher(check).replaceAll(match -> {
                if (match.group(3) != null) return Matcher.quoteReplacement(match.group(3));
                String hex = match.group(1) != null ? match.group(1) : match.group(2);
                return Matcher.quoteReplacement(String.valueOf((char) Integer.parseInt(hex, 16)));
            });
            for (String form : tokenForms) if (check.contains(form)) return "[token]";
        }
        return text;
    }

    private Object redactAll(Object value) {
        if (token == null) return value;
        if (value instanceof String text) return redact(text);
        if (value instanceof List<?> items) {
            List<Object> out = new ArrayList<>();
            for (Object item : items) out.add(redactAll(item));
            return Collections.unmodifiableList(out);
        }
        if (value instanceof Map<?, ?> map) {
            Map<String, Object> out = new LinkedHashMap<>();
            map.forEach((key, item) -> out.put(redact((String) key), redactAll(item)));
            return Collections.unmodifiableMap(out);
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

    /** the bounds, headers and retries of one call, and what ends it from another thread */
    record Call(Duration timeout, Bound deadline, Map<String, String> headers, RetryOptions retry, Stop stop) {
        Call(Duration timeout, Bound deadline, Map<String, String> headers, RetryOptions retry) {
            this(timeout, deadline, headers, retry, new Stop());
        }

        static Call of(WaitOptions options) {
            RequestOptions request = options instanceof RequestOptions value ? value : null;
            return new Call(options.timeout, Bound.at(options.deadline), request == null ? Map.of() : request.headers, request == null ? null : request.retry);
        }

        static Call until(Bound deadline) {
            return new Call(null, deadline, Map.of(), null);
        }

        Call within(Duration timeout, Bound deadline) {
            return new Call(timeout, deadline, headers, retry, stop);
        }
    }

    record Answer(int status, HttpHeaders headers, Chunks body, Bound until) {
        byte[] bytes() throws IOException, InterruptedException, TimeoutException {
            return body.all(until, Integer.MAX_VALUE);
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
        return request(operation, parts, call, (answer, attempt) -> model(operation, answer, model));
    }

    static <T> T model(Operation operation, Answer answer, Function<Map<String, ?>, T> model) throws IOException, InterruptedException, TimeoutException {
        return model(operation, answer.status(), readJson(operation, answer), model);
    }

    @SuppressWarnings("unchecked")
    private static <T> T model(Operation operation, int status, Object value, Function<Map<String, ?>, T> model) {
        if (!(value instanceof Map<?, ?>)) throw KyoraException.of(operation, "bad_response", status, "the answer is not a JSON object");
        try {
            T out = model.apply((Map<String, ?>) value);
            if (out instanceof ListPage<?> page) KyoraModel.answered(page.items(), operation, status);
            else if (out instanceof ObjectPage page) KyoraModel.answered(page.items(), operation, status);
            else KyoraModel.answered(out, operation, status);
            return out;
        } catch (KyoraException | IllegalArgumentException malformed) {
            throw KyoraException.of(operation, "bad_response", status, malformed.getMessage());
        }
    }

    static Object readJson(Operation operation, Answer answer) throws IOException, InterruptedException, TimeoutException {
        if (answer.status() == 204) return null;
        byte[] text = answer.body().all(answer.until(), MAX_JSON_BYTES);
        if (text.length > MAX_JSON_BYTES) throw KyoraException.of(operation, "bad_response", answer.status(), "the answer is longer than " + MAX_JSON_BYTES + " bytes");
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
        RetryOptions policy = policy(call.retry());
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
                    Answer answer = once(operation, parts, headers, until, call.stop());
                    boolean kept = false;
                    try {
                        if (answer.status() < 300 || (parts.acceptMissing && answer.status() == 404)) {
                            if (reader != null) return reader.read(answer, attempt);
                            kept = true;
                            @SuppressWarnings("unchecked")
                            T open = (T) answer;
                            return open;
                        }
                        error = failure(operation, answer, errorBound(parts.headersTimeout, sent, until));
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
                if (attempt >= policy.maxAttempts() || !error.retryable() || error.retryCode == KyoraException.RetryCode.TIMEOUT) throw error;
                if (parts.body instanceof InputStream || !(repeatable || error.status() == 429)) throw error;
                long wait = error.retryAfterMs() != null ? error.retryAfterMs() : policy.backoffMs(attempt);
                if (wait > policy.maxRetryAfter().toMillis() || !until.allows(wait)) throw error;
                call.stop().pause(wait);
            }
        } catch (InterruptedException interrupted) {
            throw cancelled(operation.id());
        }
    }

    /** a call's own retries over the client's */
    RetryOptions policy(RetryOptions own) {
        return own == null ? retry : own.over(retry);
    }

    /** until when an error body may be read: within the time of its headers, and never without a limit */
    Bound errorBound(Duration headersTimeout, long sent, Bound until) {
        Bound headers = headersTimeout == null ? Bound.NONE : new Bound(sent + headersTimeout.toNanos(), true);
        return headers.and(until.limited() ? until : Bound.after(errorBodyTimeout));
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

    private Answer once(Operation operation, Parts parts, Map<String, String> headers, Bound until, Stop stop) throws InterruptedException, TimeoutException {
        HttpRequest.Builder request = HttpRequest.newBuilder(uri(operation, parts));
        // the JDK offers an h2c upgrade on plain http, which proxies and simple servers trip over
        request.version(baseUrl.startsWith("https:") ? HttpClient.Version.HTTP_2 : HttpClient.Version.HTTP_1_1);
        Map<String, String> all = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
        all.putAll(headers);
        if (token != null) all.put("authorization", "Bearer " + token);
        request.method(operation.method(), publisher(operation, parts, all));
        all.forEach(request::setHeader);
        until.check();
        Chunks body = new Chunks(until);
        CompletableFuture<HttpResponse<Chunks>> pending = stop.send(body, () -> http.sendAsync(request.build(), info -> body));
        HttpResponse<Chunks> response;
        try {
            response = pending.get(Bound.after(parts.headersTimeout).and(until).left(), TimeUnit.NANOSECONDS);
        } catch (InterruptedException | TimeoutException | CancellationException stopped) {
            pending.cancel(true);
            body.close();
            if (parts.body instanceof InputStream stream) Background.close(stream);
            throw stopped;
        } catch (ExecutionException error) {
            throw network(operation, "can't reach " + baseUrl, error.getCause());
        }
        int status = response.statusCode();
        if (status >= 300 && status < 400) {
            response.body().close();
            throw KyoraException.of(operation, "bad_response", status, "unexpected redirect, check baseUrl");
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
    private KyoraException failure(Operation operation, Answer answer, Bound until) throws InterruptedException {
        byte[] bytes;
        boolean damaged = false;
        try {
            bytes = answer.body().all(until, MAX_ERROR_BYTES);
        } catch (TimeoutException stalled) {
            // kyora had answered, so nothing is left to find out by asking again
            throw new KyoraException.Details("timeout", 0, operation.id() + ": the error answer (HTTP " + answer.status() + ") did not end in time").operation(operation.id()).finalRefusal(true).damaged(true).build();
        } catch (IOException broken) {
            // the status is known and says enough
            bytes = new byte[0];
            damaged = true;
        }
        // read before the token is taken out, which can hit a field's name
        Map<?, ?> said = Map.of();
        try {
            if (Json.parse(bytes) instanceof Map<?, ?> map) said = map;
        } catch (IOException notJson) {
            // a gateway's page: its status says what is known
        }
        int status = answer.status();
        String code = said.get("error") instanceof String text && !text.isEmpty() ? text : "http_" + status;
        String raw = redact(new String(bytes, StandardCharsets.UTF_8).strip());
        String message = "HTTP " + status;
        if (said.get("message") instanceof String text && !text.isEmpty()) message = redact(text);
        else if (!raw.isEmpty() && !raw.startsWith("<")) message = raw.substring(0, Math.min(200, raw.length()));
        ErrorCodes.Entry entry = ErrorCodes.find(code);
        ErrorClass family = entry == null ? ErrorClass.ofStatus(status) : entry.errorClass();
        boolean canRetry = entry == null ? family == ErrorClass.TRANSIENT : entry.retryable(status);
        KyoraException.Details details = new KyoraException.Details(code, status, operation.id() + ": " + message).displayCode(redact(code))
                .operation(operation.id()).errorClass(family).retryable(canRetry).damaged(damaged).body((Map<String, Object>) redactAll(said));
        if (said.get("retryAfterMs") instanceof Number after && after.doubleValue() >= 0 && Double.isFinite(after.doubleValue())) details.retryAfterMs(Math.round(after.doubleValue()));
        else details.retryAfterMs(parseRetryAfter(answer.header("retry-after"), Instant.now()));
        if (said.get("retryable") instanceof Boolean retryable) {
            details.retryable(retryable).finalRefusal(!retryable);
            // a refusal the answer itself calls final is a limit, not something to wait out
            if (!retryable && family == ErrorClass.TRANSIENT) details.errorClass(ErrorClass.LIMIT);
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
