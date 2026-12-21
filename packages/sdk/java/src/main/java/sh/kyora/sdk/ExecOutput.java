package sh.kyora.sdk;

import java.nio.charset.StandardCharsets;

/** A piece of a command's output, which may end mid-line or mid-character. */
public record ExecOutput(Stream stream, byte[] data) {
    /** where a command wrote it */
    public enum Stream { STDOUT, STDERR }

    public String text() {
        return new String(data, StandardCharsets.UTF_8);
    }
}
