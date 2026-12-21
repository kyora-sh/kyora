package sh.kyora.sdk;

import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.time.Duration;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.function.Function;
import sh.kyora.sdk.model.Health;
import sh.kyora.sdk.model.Me;
import sh.kyora.sdk.model.RegionList;
import sh.kyora.sdk.model.SetRegionResponse;
import sh.kyora.sdk.model.Usage;

/**
 * A client of the kyora API, safe to share between threads. Calls block; interrupt the thread to
 * stop one, or run it with {@link #async} and cancel the future.
 */
public final class Kyora {
    private final Transport transport;
    private final String region;
    private final Sandboxes sandboxes;
    private final Exec exec;
    private final Files files;
    private final Snapshots snapshots;
    private final Ports ports;
    private final Storage storage;
    private final Domains domains;
    private final Pages pages;
    private final Tokens tokens;
    private final Networks networks;
    private final Secrets secrets;

    private Kyora(Builder builder) {
        String base = builder.baseUrl;
        if (base == null) base = Optional.ofNullable(builder.environment.get("KYORA_VMS_URL")).map(String::strip).filter(value -> !value.isEmpty()).orElse(Defaults.BASE_URL);
        base = base.replaceAll("/+$", "");
        URI uri = URI.create(base);
        if (uri.getHost() == null || !("http".equals(uri.getScheme()) || "https".equals(uri.getScheme()))) throw new IllegalArgumentException("baseUrl must be an http or https URL");
        String token = builder.token != null ? builder.token : Optional.ofNullable(builder.environment.get("KYORA_TOKEN")).filter(value -> !value.isEmpty()).orElse(null);
        HttpClient http = builder.httpClient != null ? builder.httpClient : HttpClient.newHttpClient();
        // a redirect would carry the token to wherever it points
        if (http.followRedirects() != HttpClient.Redirect.NEVER) throw new IllegalArgumentException("the HttpClient must not follow redirects");
        String userAgent = builder.userAgent != null ? builder.userAgent : "kyora-sdk-java (api " + Api.VERSION + ")";
        transport = new Transport(base, token, userAgent, builder.timeout, builder.retry, http);
        region = builder.region;
        sandboxes = new Sandboxes(transport, region);
        exec = new Exec(transport);
        files = new Files(transport);
        snapshots = new Snapshots(transport, sandboxes);
        ports = new Ports(transport);
        storage = new Storage(transport, region);
        domains = new Domains(transport);
        pages = new Pages(transport);
        tokens = new Tokens(transport);
        networks = new Networks(transport);
        secrets = new Secrets(transport);
    }

    /** A client with the token of the KYORA_TOKEN environment variable. */
    public static Kyora create() {
        return builder().build();
    }

    public static Builder builder() {
        return new Builder();
    }

    public String baseUrl() {
        return transport.baseUrl;
    }

    public Optional<String> region() {
        return Optional.ofNullable(region);
    }

    public Sandboxes sandboxes() {
        return sandboxes;
    }

    public Exec exec() {
        return exec;
    }

    public Files files() {
        return files;
    }

    public Snapshots snapshots() {
        return snapshots;
    }

    public Ports ports() {
        return ports;
    }

    public Storage storage() {
        return storage;
    }

    public Domains domains() {
        return domains;
    }

    public Pages pages() {
        return pages;
    }

    public Tokens tokens() {
        return tokens;
    }

    public Networks networks() {
        return networks;
    }

    public Secrets secrets() {
        return secrets;
    }

    public Health health() {
        return health(CallOptions.DEFAULT);
    }

    /** Kyora's health and free capacity; needs no token. */
    public Health health(CallOptions options) {
        return transport.json(Operation.GET_HEALTH, Transport.Parts.none(), Transport.Call.of(options), Health::fromMap);
    }

    public RegionList regions() {
        return regions(CallOptions.DEFAULT);
    }

    public RegionList regions(CallOptions options) {
        return transport.json(Operation.LIST_REGIONS, Transport.Parts.none(), Transport.Call.of(options), RegionList::fromMap);
    }

    public Me me() {
        return me(CallOptions.DEFAULT);
    }

    /** The account the token acts for, with its limits. */
    public Me me(CallOptions options) {
        return transport.json(Operation.GET_ME, Transport.Parts.none(), Transport.Call.of(options), Me::fromMap);
    }

    public Usage usage() {
        return usage(null, CallOptions.DEFAULT);
    }

    /** Usage and its estimated cost for a month (YYYY-MM, null for this one). */
    public Usage usage(String month, CallOptions options) {
        return transport.json(Operation.GET_USAGE, Transport.Parts.none().query("month", month), Transport.Call.of(options), Usage::fromMap);
    }

    public Optional<String> setDefaultRegion(String region) {
        return setDefaultRegion(region, CallOptions.DEFAULT);
    }

    /** Where the account's creates go when they name no region; null lets kyora pick. */
    public Optional<String> setDefaultRegion(String region, CallOptions options) {
        Map<String, Object> body = Collections.singletonMap("region", region);
        return transport.json(Operation.SET_DEFAULT_REGION, Transport.Parts.body(body), Transport.Call.of(options), fields -> SetRegionResponse.fromMap(fields).region());
    }

    public RawResponse call(Operation operation, CallInput input) {
        return call(operation, input, CallOptions.DEFAULT);
    }

    /** Any operation of the API, for what the SDK has no method for. Errors, retries and idempotency keys work as everywhere. */
    public RawResponse call(Operation operation, CallInput input, CallOptions options) {
        Transport.Parts parts = Transport.Parts.none().with(input.body).contentType(input.contentType);
        parts.path.putAll(input.path);
        parts.query.putAll(input.query);
        if (operation.takesIdempotencyKey()) {
            // before the merge below, which would drop one of two keys
            parts.idempotencyKey = Transport.callerKey(operation, Transport.callerKey(operation, null, input.headers), options.headers);
        }
        Map<String, String> headers = new LinkedHashMap<>(options.headers);
        input.headers.forEach((name, value) -> {
            headers.keySet().removeIf(name::equalsIgnoreCase);
            headers.put(name, value);
        });
        Transport.Call call = Transport.Call.of(options);
        call = new Transport.Call(call.timeout(), call.deadline(), headers, call.retry());
        boolean decoded = !operation.method().equals("HEAD") && (operation.response() == Operation.Response.JSON || operation.response() == Operation.Response.NONE);
        if (decoded) {
            return transport.request(operation, parts, call, (answer, attempt) -> new RawResponse(answer.status(), answer.headers(), Transport.readJson(operation, answer), InputStream.nullInputStream()));
        }
        Transport.Answer answer = transport.send(operation, parts, call);
        return new RawResponse(answer.status(), answer.headers(), null, new BodyStream(transport, operation, answer));
    }

    /**
     * Runs calls on a thread of their own: {@code kyora.async(k -> k.sandboxes().create())}.
     * Cancelling the future interrupts them, which stops the request and cleans up.
     */
    public <T> CompletableFuture<T> async(Function<Kyora, T> calls) {
        return Background.future(() -> calls.apply(this));
    }

    @Override
    public String toString() {
        return transport.redact("Kyora{baseUrl=" + transport.baseUrl + ", region=" + region) + ", token=" + transport.describeToken() + "}";
    }

    public static final class Builder {
        private String token;
        private String baseUrl;
        private String region;
        private String userAgent;
        private Duration timeout = Defaults.TIMEOUT;
        private RetryOptions retry = RetryOptions.DEFAULT;
        private HttpClient httpClient;
        Map<String, String> environment = System.getenv();

        private Builder() {}

        /** default: the KYORA_TOKEN environment variable */
        public Builder token(String value) {
            token = value;
            return this;
        }

        /** default: the KYORA_VMS_URL environment variable, then {@link Defaults#BASE_URL} */
        public Builder baseUrl(String value) {
            baseUrl = value;
            return this;
        }

        /** where creates and restores go when they name no region; unset, kyora picks */
        public Builder region(String value) {
            region = value;
            return this;
        }

        public Builder userAgent(String value) {
            userAgent = value;
            return this;
        }

        /** how long a call that does not stream may take, retries included */
        public Builder timeout(Duration value) {
            timeout = Checks.notNegative("timeout", value);
            return this;
        }

        /** over {@link RetryOptions#DEFAULT}; {@link RetryOptions#NONE} for one try per call */
        public Builder retry(RetryOptions value) {
            retry = value == RetryOptions.NONE ? value : value.over(RetryOptions.DEFAULT);
            return this;
        }

        /** a client of your own, for a proxy or an SSL context; it must not follow redirects */
        public Builder httpClient(HttpClient value) {
            httpClient = value;
            return this;
        }

        public Kyora build() {
            return new Kyora(this);
        }
    }
}
