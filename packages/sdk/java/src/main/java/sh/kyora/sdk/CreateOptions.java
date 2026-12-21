package sh.kyora.sdk;

import java.util.Optional;
import java.util.function.Consumer;
import sh.kyora.sdk.model.QueueTicket;

/** Options of a sandbox create. */
public final class CreateOptions extends RequestOptions {
    static final CreateOptions DEFAULT = builder().build();

    final String idempotencyKey;
    final Consumer<QueueTicket> onQueued;
    final Consumer<Optional<Boolean>> onReplayed;

    private CreateOptions(Builder builder) {
        super(builder);
        idempotencyKey = builder.idempotencyKey;
        onQueued = builder.onQueued;
        onReplayed = builder.onReplayed;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends RequestOptions.Builder<Builder> {
        private String idempotencyKey;
        private Consumer<QueueTicket> onQueued;
        private Consumer<Optional<Boolean>> onReplayed;

        private Builder() {}

        /** the create's Idempotency-Key, a fresh one by default; the same create with the same key answers the sandbox it made */
        public Builder idempotencyKey(String value) {
            idempotencyKey = value;
            return this;
        }

        /** each ticket while the create waits in line */
        public Builder onQueued(Consumer<QueueTicket> value) {
            onQueued = value;
            return this;
        }

        /** once the create is answered: true when an earlier request under the same key started it, false when this one did, empty when kyora doesn't say */
        public Builder onReplayed(Consumer<Optional<Boolean>> value) {
            onReplayed = value;
            return this;
        }

        public CreateOptions build() {
            return new CreateOptions(this);
        }
    }
}
