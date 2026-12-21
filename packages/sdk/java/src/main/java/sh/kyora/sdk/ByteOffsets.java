package sh.kyora.sdk;

/** A position in a command's output, in bytes of each stream. */
public record ByteOffsets(long stdout, long stderr) {
    public static final ByteOffsets START = new ByteOffsets(0, 0);
}
