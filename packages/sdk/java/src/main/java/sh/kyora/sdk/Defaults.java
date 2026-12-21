package sh.kyora.sdk;

import java.time.Duration;

/** What the SDK uses when neither the client nor the call says otherwise. Retries are in {@link RetryOptions#DEFAULT}. */
public final class Defaults {
    public static final String BASE_URL = Api.BASE_URL;
    /** a call that does not stream, retries included */
    public static final Duration TIMEOUT = Duration.ofSeconds(30);
    /** a create */
    public static final Duration CREATE_TIMEOUT = Duration.ofMinutes(2);
    /** a create that queues, on top of its wait */
    public static final Duration QUEUE_GRACE = Duration.ofMinutes(1);
    /** waiting for a sandbox to run or a snapshot to be ready */
    public static final Duration POLL_TIMEOUT = Duration.ofHours(1);
    /** each request of an upload; the whole upload is unbounded */
    public static final Duration TRANSFER_TIMEOUT = Duration.ofMinutes(10);
    /** the first answer of a new command */
    public static final Duration EXEC_START_TIMEOUT = Duration.ofMinutes(2);
    /** the first answer of a reattach */
    public static final Duration EXEC_ATTACH_TIMEOUT = Duration.ofSeconds(30);
    /** reading an error answer of a call that has no timeout */
    public static final Duration ERROR_BODY_TIMEOUT = Duration.ofSeconds(30);
    /** the silence after which a command's stream counts as broken */
    public static final Duration EXEC_IDLE = Duration.ofMinutes(1);
    /** how long a broken stream is reattached to */
    public static final Duration REATTACH_WINDOW = Duration.ofMinutes(2);
    /** the output of each stream an exec result keeps */
    public static final int MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

    private Defaults() {}
}
