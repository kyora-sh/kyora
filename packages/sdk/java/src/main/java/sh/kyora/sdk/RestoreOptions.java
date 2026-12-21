package sh.kyora.sdk;

import java.time.Duration;
import java.util.Optional;
import java.util.function.Consumer;
import sh.kyora.sdk.model.QueueTicket;
import sh.kyora.sdk.model.Sandbox;

/** Options of a restore. */
public final class RestoreOptions extends RequestOptions {
    static final RestoreOptions DEFAULT = builder().build();

    final String idempotencyKey;
    final Consumer<QueueTicket> onQueued;
    final Consumer<Optional<Boolean>> onReplayed;
    final Consumer<Sandbox> onProgress;
    final Duration interval;
    final boolean wait;

    private RestoreOptions(Builder builder) {
        super(builder);
        idempotencyKey = builder.idempotencyKey;
        onQueued = builder.onQueued;
        onReplayed = builder.onReplayed;
        onProgress = builder.onProgress;
        interval = builder.interval;
        wait = builder.wait;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends RequestOptions.Builder<Builder> {
        private String idempotencyKey;
        private Consumer<QueueTicket> onQueued;
        private Consumer<Optional<Boolean>> onReplayed;
        private Consumer<Sandbox> onProgress;
        private Duration interval;
        private boolean wait = true;

        private Builder() {}

        /** the restore's Idempotency-Key, a fresh one by default */
        public Builder idempotencyKey(String value) {
            idempotencyKey = value;
            return this;
        }

        /** each ticket while the restore waits in line */
        public Builder onQueued(Consumer<QueueTicket> value) {
            onQueued = value;
            return this;
        }

        /** once the restore is answered: true when an earlier request under the same key started it, false when this one did, empty when kyora doesn't say */
        public Builder onReplayed(Consumer<Optional<Boolean>> value) {
            onReplayed = value;
            return this;
        }

        /** each state while the sandbox is waited on */
        public Builder onProgress(Consumer<Sandbox> value) {
            onProgress = value;
            return this;
        }

        /** the first wait between polls, doubled up to 5 s (default 1 s) */
        public Builder interval(Duration value) {
            interval = Checks.notNegative("interval", value);
            return this;
        }

        /** false: return once the sandbox exists, before it runs */
        public Builder waitUntilDone(boolean value) {
            wait = value;
            return this;
        }

        public RestoreOptions build() {
            return new RestoreOptions(this);
        }
    }
}
