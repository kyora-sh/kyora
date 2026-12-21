package sh.kyora.sdk;

import java.time.Duration;

final class Checks {
    private Checks() {}

    static Duration notNegative(String name, Duration value) {
        if (value.isNegative()) throw new IllegalArgumentException(name + " must not be negative");
        return value;
    }
}
