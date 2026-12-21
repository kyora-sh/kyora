package sh.kyora.sdk;

import java.nio.charset.StandardCharsets;

/** A file to upload: its path relative to the destination, its bytes and its mode. Parent directories are created. */
public record FileInput(String path, byte[] data, int mode) {
    /** rw-r--r-- */
    public static final int DEFAULT_MODE = 0644;

    public static FileInput of(String path, byte[] data) {
        return new FileInput(path, data, DEFAULT_MODE);
    }

    public static FileInput of(String path, String text) {
        return of(path, text.getBytes(StandardCharsets.UTF_8));
    }

    public FileInput withMode(int mode) {
        return new FileInput(path, data, mode);
    }
}
