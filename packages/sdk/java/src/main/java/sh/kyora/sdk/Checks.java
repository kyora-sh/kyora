package sh.kyora.sdk;

import java.time.Duration;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

final class Checks {
    private Checks() {}

    static Duration notNegative(String name, Duration value) {
        if (value.isNegative()) throw new IllegalArgumentException(name + " must not be negative");
        return value;
    }

    /** an unmodifiable copy that keeps the caller's order, which Map.copyOf does not */
    static <V> Map<String, V> copy(Map<String, V> map) {
        return Collections.unmodifiableMap(new LinkedHashMap<>(map));
    }
}
