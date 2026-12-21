package sh.kyora.sdk;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/** The arguments of a raw call: path parameters, query, headers and body. */
public final class CallInput {
    static final CallInput EMPTY = builder().build();

    final Map<String, Object> path;
    final Map<String, Object> query;
    final Map<String, String> headers;
    final String contentType;
    final Object body;

    private CallInput(Builder builder) {
        path = Collections.unmodifiableMap(new LinkedHashMap<>(builder.path));
        query = Collections.unmodifiableMap(new LinkedHashMap<>(builder.query));
        headers = Map.copyOf(builder.headers);
        contentType = builder.contentType;
        body = builder.body;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder {
        private final Map<String, Object> path = new LinkedHashMap<>();
        private final Map<String, Object> query = new LinkedHashMap<>();
        private final Map<String, String> headers = new LinkedHashMap<>();
        private String contentType;
        private Object body;

        private Builder() {}

        /** a path parameter: a string or an integer */
        public Builder path(String name, Object value) {
            path.put(name, value);
            return this;
        }

        /** a query parameter: a string, a number, a boolean, or a list of strings to repeat it */
        public Builder query(String name, Object value) {
            query.put(name, value);
            return this;
        }

        public Builder header(String name, String value) {
            headers.put(name, value);
            return this;
        }

        /** of a binary body */
        public Builder contentType(String value) {
            contentType = value;
            return this;
        }

        /** a model, map, list or plain value for a JSON operation; a byte[], String or InputStream for one that takes bytes */
        public Builder body(Object value) {
            body = value;
            return this;
        }

        public CallInput build() {
            return new CallInput(this);
        }
    }
}
