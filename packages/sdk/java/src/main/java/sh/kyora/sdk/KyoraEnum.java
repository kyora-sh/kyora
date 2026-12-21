package sh.kyora.sdk;

import java.util.Objects;

/** A string the API picks from a list that can grow. Compare with {@code equals}; a value this SDK does not know is kept as it is. */
public abstract class KyoraEnum {
    private final String value;

    protected KyoraEnum(String value) {
        this.value = Objects.requireNonNull(value, "value");
    }

    /** the value on the wire */
    public final String value() {
        return value;
    }

    @Override
    public final boolean equals(Object other) {
        return other != null && other.getClass() == getClass() && ((KyoraEnum) other).value.equals(value);
    }

    @Override
    public final int hashCode() {
        return value.hashCode();
    }

    @Override
    public final String toString() {
        return value;
    }
}
