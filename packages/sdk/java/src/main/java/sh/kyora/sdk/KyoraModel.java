package sh.kyora.sdk;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.Function;

/**
 * An immutable JSON object of the API with typed accessors. Fields this SDK does not know are kept:
 * {@link #toMap()} has them, and {@link #has(String)} tells an explicit null from an absent field.
 */
public abstract class KyoraModel {
    protected static final Function<Object, Object> ANY = value -> value;
    protected static final Function<Object, String> STRING = value -> (String) value;
    protected static final Function<Object, Boolean> BOOLEAN = value -> (Boolean) value;
    protected static final Function<Object, Double> DOUBLE = value -> ((Number) value).doubleValue();
    protected static final Function<Object, Long> LONG = KyoraModel::integer;

    private final Map<String, Object> fields;
    /** the operation this answered and its HTTP status, for what turns out to be malformed later */
    private Operation operation;
    private int status;

    protected KyoraModel(Map<String, ?> fields) {
        this.fields = object(fields);
    }

    /** the JSON object: strings, longs, doubles, booleans, nulls, lists and maps, all unmodifiable */
    public final Map<String, Object> toMap() {
        return fields;
    }

    /** whether the object carries the field, be it null */
    public final boolean has(String field) {
        return fields.containsKey(field);
    }

    /** the fields whose values toString leaves out */
    protected Set<String> secretFields() {
        return Set.of();
    }

    protected final <T> T read(String field, Function<Object, T> decoder) {
        Object value = fields.get(field);
        if (value == null) return null;
        try {
            T decoded = decoder.apply(value);
            if (operation != null) answered(decoded, operation, status);
            return decoded;
        } catch (ClassCastException | ArithmeticException error) {
            throw invalid(field, "has an unexpected type");
        }
    }

    protected final <T> T require(String field, T value) {
        if (value == null) throw invalid(field, "is missing");
        return value;
    }

    private KyoraException invalid(String field, String problem) {
        String message = getClass().getSimpleName() + "." + field + " " + problem;
        return operation == null ? new KyoraException("bad_response", 0, message) : KyoraException.of(operation, "bad_response", status, message);
    }

    static void answered(Object value, Operation operation, int status) {
        if (value instanceof KyoraModel model) {
            model.operation = operation;
            model.status = status;
        } else if (value instanceof List<?> items) {
            for (Object item : items) answered(item, operation, status);
        } else if (value instanceof Map<?, ?> items) {
            for (Object item : items.values()) answered(item, operation, status);
        }
    }

    protected static <T> Function<Object, T> enumOf(Function<String, T> constructor) {
        return value -> constructor.apply((String) value);
    }

    @SuppressWarnings("unchecked")
    protected static <T> Function<Object, T> model(Function<Map<String, ?>, T> constructor) {
        return value -> constructor.apply((Map<String, ?>) value);
    }

    protected static <T> Function<Object, List<T>> listOf(Function<Object, T> decoder) {
        return value -> {
            List<T> out = new ArrayList<>();
            for (Object item : (List<?>) value) out.add(item == null ? null : decoder.apply(item));
            return Collections.unmodifiableList(out);
        };
    }

    protected static <T> Function<Object, Map<String, T>> mapOf(Function<Object, T> decoder) {
        return value -> {
            Map<String, T> out = new LinkedHashMap<>();
            ((Map<?, ?>) value).forEach((key, item) -> out.put((String) key, item == null ? null : decoder.apply(item)));
            return Collections.unmodifiableMap(out);
        };
    }

    private static Long integer(Object value) {
        if (value instanceof Double number && number == Math.rint(number) && Math.abs(number) < 1L << 53) return number.longValue();
        return (Long) value;
    }

    private static Map<String, Object> object(Map<?, ?> value) {
        Map<String, Object> out = new LinkedHashMap<>();
        value.forEach((key, item) -> out.put((String) key, encode(item)));
        return Collections.unmodifiableMap(out);
    }

    /** a value as unmodifiable JSON; an IllegalArgumentException when JSON has no such thing */
    static Object encode(Object value) {
        if (value == null || value instanceof String || value instanceof Boolean || value instanceof Long || value instanceof java.math.BigInteger) return value;
        if (value instanceof Integer || value instanceof Short || value instanceof Byte) return ((Number) value).longValue();
        if (value instanceof Number number) {
            if (!Double.isFinite(number.doubleValue())) throw new IllegalArgumentException(number + " is not a JSON number");
            return number.doubleValue();
        }
        if (value instanceof KyoraEnum item) return item.value();
        if (value instanceof KyoraModel item) return item.fields;
        if (value instanceof Map<?, ?> map) return object(map);
        if (value instanceof Iterable<?> items) {
            List<Object> out = new ArrayList<>();
            for (Object item : items) out.add(encode(item));
            return Collections.unmodifiableList(out);
        }
        throw new IllegalArgumentException(value.getClass().getName() + " is not a JSON value");
    }

    @Override
    public final boolean equals(Object other) {
        return other != null && other.getClass() == getClass() && ((KyoraModel) other).fields.equals(fields);
    }

    @Override
    public final int hashCode() {
        return fields.hashCode();
    }

    @Override
    public final String toString() {
        Map<String, Object> shown = new LinkedHashMap<>(fields);
        for (String secret : secretFields()) shown.replace(secret, "[redacted]");
        return getClass().getSimpleName() + shown;
    }

    /** What every model's builder has. */
    public abstract static class Builder<B extends Builder<B>> {
        private final Map<String, Object> fields;

        protected Builder(Map<String, ?> fields) {
            this.fields = new LinkedHashMap<>(fields);
        }

        /** a field this SDK has no method for */
        public final B field(String name, Object value) {
            return put(name, value, true);
        }

        @SuppressWarnings("unchecked")
        protected final B put(String name, Object value, boolean nullable) {
            if (!nullable) Objects.requireNonNull(value, name);
            fields.put(name, encode(value));
            return (B) this;
        }

        protected final Map<String, Object> complete(String type, String... required) {
            for (String name : required) if (!fields.containsKey(name)) throw new IllegalStateException(type + "." + name + " is required");
            return fields;
        }
    }
}
