package sh.kyora.sdk;

import java.nio.charset.StandardCharsets;
import java.util.Objects;

/** A file to upload: its path relative to the destination, its bytes and its mode. Parent directories are created. */
public final class FileInput {
    /** rw-r--r-- */
    public static final int DEFAULT_MODE = 0644;

    private final String path;
    final byte[] bytes;
    private final int mode;

    private FileInput(String path, byte[] bytes, int mode) {
        this.path = Objects.requireNonNull(path, "path");
        this.bytes = bytes;
        this.mode = mode;
    }

    /** a file with a copy of these bytes */
    public static FileInput of(String path, byte[] data) {
        return new FileInput(path, data.clone(), DEFAULT_MODE);
    }

    public static FileInput of(String path, String text) {
        return new FileInput(path, text.getBytes(StandardCharsets.UTF_8), DEFAULT_MODE);
    }

    public FileInput withMode(int mode) {
        return new FileInput(path, bytes, mode);
    }

    public String path() {
        return path;
    }

    /** a copy of the bytes */
    public byte[] data() {
        return bytes.clone();
    }

    public int mode() {
        return mode;
    }
}
