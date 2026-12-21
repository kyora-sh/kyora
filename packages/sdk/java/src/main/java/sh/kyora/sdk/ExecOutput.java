package sh.kyora.sdk;

import java.nio.charset.StandardCharsets;

/** A piece of a command's output, which may end mid-line or mid-character. */
public final class ExecOutput {
    /** where a command wrote it */
    public enum Stream { STDOUT, STDERR }

    private final Stream stream;
    final byte[] bytes;

    ExecOutput(Stream stream, byte[] bytes) {
        this.stream = stream;
        this.bytes = bytes;
    }

    public Stream stream() {
        return stream;
    }

    /** a copy of the bytes */
    public byte[] data() {
        return bytes.clone();
    }

    public String text() {
        return new String(bytes, StandardCharsets.UTF_8);
    }
}
