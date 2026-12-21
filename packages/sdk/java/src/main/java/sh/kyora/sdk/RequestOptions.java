package sh.kyora.sdk;

import java.util.LinkedHashMap;
import java.util.Map;

/** Options of calls that also take headers and their own retries. */
public abstract class RequestOptions extends WaitOptions {
    final Map<String, String> headers;
    final RetryOptions retry;

    RequestOptions(Builder<?> builder) {
        super(builder);
        headers = Checks.copy(builder.headers);
        retry = builder.retry;
    }

    /** What the builders of these options have. */
    public abstract static class Builder<B extends Builder<B>> extends WaitOptions.Builder<B> {
        private final Map<String, String> headers = new LinkedHashMap<>();
        private RetryOptions retry;

        Builder() {}

        /** a header sent with the request */
        public B header(String name, String value) {
            headers.put(name, value);
            return self();
        }

        /** headers sent with the request */
        public B headers(Map<String, String> value) {
            headers.putAll(value);
            return self();
        }

        /** over the client's; {@link RetryOptions#NONE} for one try */
        public B retry(RetryOptions value) {
            retry = value;
            return self();
        }
    }
}
