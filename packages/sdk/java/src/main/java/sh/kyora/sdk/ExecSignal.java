package sh.kyora.sdk;

import java.util.Optional;
import java.util.OptionalLong;

/** The signal that ended a command, as kyora reports it: a Linux name such as SIGKILL, or a number. Exactly one is there. */
public final class ExecSignal {
    private final Object value;

    private ExecSignal(Object value) {
        this.value = value;
    }

    /** the signal of an exit frame; null when it has none */
    static ExecSignal of(Object value) {
        return value instanceof String || value instanceof Long ? new ExecSignal(value) : null;
    }

    public Optional<String> name() {
        return value instanceof String name ? Optional.of(name) : Optional.empty();
    }

    public OptionalLong number() {
        return value instanceof Long number ? OptionalLong.of(number) : OptionalLong.empty();
    }

    @Override
    public boolean equals(Object other) {
        return other instanceof ExecSignal signal && signal.value.equals(value);
    }

    @Override
    public int hashCode() {
        return value.hashCode();
    }

    /** the name or the number */
    @Override
    public String toString() {
        return value.toString();
    }
}
