package sh.kyora.sdk;

import java.util.Optional;

/**
 * The call stopped waiting while the command may still run: its deadline passed ({@code timeout}) or
 * its stream broke and could not be reattached in time ({@code stream_lost}). Any other error of a
 * command that had started comes as one too, with its own code. Carry on with
 * {@link Exec#attach(String, String, ByteOffsets, ExecOptions)} from {@link #offsets()}, or run the
 * same request with the same key.
 */
public final class ExecDetachedException extends KyoraException {
    private static final long serialVersionUID = 1L;

    private final String execId;
    private final String key;
    private final transient ByteOffsets offsets;

    ExecDetachedException(Details details, String execId, String key, ByteOffsets offsets) {
        super(details);
        this.execId = execId;
        this.key = key;
        this.offsets = offsets;
    }

    /** the command's id, when kyora named it */
    public Optional<String> execId() {
        return Optional.ofNullable(execId);
    }

    /** the exec key the command runs under */
    public Optional<String> key() {
        return Optional.ofNullable(key);
    }

    /** the bytes of each stream read so far */
    public ByteOffsets offsets() {
        return offsets;
    }
}
