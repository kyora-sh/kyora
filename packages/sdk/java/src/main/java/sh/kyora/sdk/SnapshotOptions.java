package sh.kyora.sdk;

import java.time.Duration;
import java.util.function.Consumer;
import sh.kyora.sdk.model.Snapshot;

/** Options of taking a snapshot. */
public final class SnapshotOptions extends RequestOptions {
    static final SnapshotOptions DEFAULT = builder().build();

    final Consumer<Snapshot> onProgress;
    final Duration interval;
    final boolean wait;

    private SnapshotOptions(Builder builder) {
        super(builder);
        onProgress = builder.onProgress;
        interval = builder.interval;
        wait = builder.wait;
    }

    public static Builder builder() {
        return new Builder();
    }

    public static final class Builder extends RequestOptions.Builder<Builder> {
        private Consumer<Snapshot> onProgress;
        private Duration interval;
        private boolean wait = true;

        private Builder() {}

        /** each state while the snapshot is waited on */
        public Builder onProgress(Consumer<Snapshot> value) {
            onProgress = value;
            return this;
        }

        /** the first wait between polls, doubled up to 5 s (default 1 s) */
        public Builder interval(Duration value) {
            interval = Checks.notNegative("interval", value);
            return this;
        }

        /** false: return once the snapshot exists, before it is ready */
        public Builder waitUntilDone(boolean value) {
            wait = value;
            return this;
        }

        public SnapshotOptions build() {
            return new SnapshotOptions(this);
        }
    }
}
