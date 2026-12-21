package sh.kyora.sdk;

import java.nio.charset.StandardCharsets;

/**
 * An entry of a downloaded archive.
 *
 * @param name as the archive has it
 * @param mtime in seconds since 1970
 * @param linkname what a link points at, else empty
 * @param data a regular file's bytes, else empty
 */
public record TarEntry(String name, Type type, int mode, long size, long mtime, String linkname, byte[] data) {
    public enum Type { FILE, DIR, SYMLINK, HARDLINK, OTHER }

    public String text() {
        return new String(data, StandardCharsets.UTF_8);
    }
}
