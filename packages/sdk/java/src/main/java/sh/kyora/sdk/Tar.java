package sh.kyora.sdk;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** Just enough tar: writes ustar with pax for long names, and reads pax, GNU long names and base-256 numbers too. */
final class Tar {
    private static final int BLOCK = 512;
    /** the uid and gid of the guest's own user */
    private static final int GUEST = 1000;

    private Tar() {}

    /** an archive of the files, with an entry for every parent directory */
    static byte[] pack(Iterable<FileInput> files) {
        long now = System.currentTimeMillis() / 1000;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        Set<String> directories = new HashSet<>();
        for (FileInput file : files) {
            String name = relative(file.path());
            for (int slash = name.indexOf('/'); slash != -1; slash = name.indexOf('/', slash + 1)) {
                String directory = name.substring(0, slash + 1);
                if (directories.add(directory)) entry(out, directory, '5', 0755, new byte[0], now);
            }
            entry(out, name, '0', file.mode(), file.data(), now);
        }
        out.writeBytes(new byte[BLOCK * 2]);
        return out.toByteArray();
    }

    /** a clean relative path; one that leaves its root or names nothing is an IllegalArgumentException */
    static String relative(String path) {
        List<String> parts = new ArrayList<>();
        for (String part : path.replace('\\', '/').split("/")) {
            if (part.isEmpty() || part.equals(".")) continue;
            if (part.equals("..")) throw new IllegalArgumentException(path + ": a path may not leave the destination");
            parts.add(part);
        }
        if (parts.isEmpty()) throw new IllegalArgumentException("\"" + path + "\" names no file");
        return String.join("/", parts);
    }

    private static void entry(ByteArrayOutputStream out, String name, char type, int mode, byte[] data, long mtime) {
        String ascii = name.replaceAll("[^\\x20-\\x7e]", "_");
        if (!ascii.equals(name) || name.length() > 100) {
            byte[] pax = paxRecord("path", name);
            header(out, "PaxHeader/" + ascii.substring(Math.max(0, ascii.length() - 90)), 'x', 0644, pax.length, mtime);
            padded(out, pax);
        }
        header(out, ascii.substring(0, Math.min(100, ascii.length())), type, mode, data.length, mtime);
        padded(out, data);
    }

    private static void padded(ByteArrayOutputStream out, byte[] data) {
        out.writeBytes(data);
        out.writeBytes(new byte[padding(data.length)]);
    }

    private static int padding(long size) {
        return (int) ((BLOCK - size % BLOCK) % BLOCK);
    }

    /** a pax record starts with its own length, that number included */
    private static byte[] paxRecord(String key, String value) {
        byte[] body = (" " + key + "=" + value + "\n").getBytes(StandardCharsets.UTF_8);
        int length = body.length;
        while (length != body.length + String.valueOf(length).length()) length = body.length + String.valueOf(length).length();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.writeBytes(String.valueOf(length).getBytes(StandardCharsets.US_ASCII));
        out.writeBytes(body);
        return out.toByteArray();
    }

    private static void header(ByteArrayOutputStream out, String name, char type, int mode, long size, long mtime) {
        byte[] block = new byte[BLOCK];
        put(block, 0, name);
        put(block, 100, octal(mode & 07777, 7));
        put(block, 108, octal(GUEST, 7));
        put(block, 116, octal(GUEST, 7));
        put(block, 124, octal(size, 11));
        put(block, 136, octal(mtime, 11));
        put(block, 148, "        ");
        put(block, 156, String.valueOf(type));
        put(block, 257, "ustar\0" + "00");
        int sum = 0;
        for (byte value : block) sum += value & 0xff;
        put(block, 148, octal(sum, 6) + "\0 ");
        out.writeBytes(block);
    }

    private static String octal(long value, int width) {
        String text = Long.toOctalString(value);
        return "0".repeat(Math.max(0, width - text.length())) + text;
    }

    private static void put(byte[] block, int offset, String text) {
        byte[] bytes = text.getBytes(StandardCharsets.US_ASCII);
        System.arraycopy(bytes, 0, block, offset, bytes.length);
    }

    /** reads an archive entry by entry */
    private static final class Cursor {
        final byte[] archive;
        int offset;

        Cursor(byte[] archive) {
            this.archive = archive;
        }

        byte[] take(long size) throws IOException {
            if (size < 0 || size > archive.length - offset) throw new IOException("the archive is truncated");
            byte[] out = Arrays.copyOfRange(archive, offset, offset + (int) size);
            offset = (int) Math.min(archive.length, (long) offset + size + padding(size));
            return out;
        }
    }

    /** the entries of a whole archive; a truncated or broken one is an IOException */
    static List<TarEntry> unpack(byte[] archive) throws IOException {
        List<TarEntry> entries = new ArrayList<>();
        Map<String, String> pax = new HashMap<>();
        String longName = null;
        String longLink = null;
        Cursor cursor = new Cursor(archive);
        while (true) {
            byte[] block = cursor.take(BLOCK);
            if (Arrays.equals(block, new byte[BLOCK])) return entries;
            if (!checksumOk(block)) throw new IOException("not a tar archive (bad header checksum)");
            char type = (char) (block[156] & 0xff);
            long size = number(block, 124, 12);
            switch (type) {
                case 'x' -> pax.putAll(parsePax(cursor.take(size)));
                case 'g' -> cursor.take(size);
                case 'L' -> longName = text(cursor.take(size));
                case 'K' -> longLink = text(cursor.take(size));
                default -> {
                    if (pax.containsKey("size")) size = decimal(pax.get("size"));
                    String prefix = text(block, 257, 6).equals("ustar") ? text(block, 345, 155) : "";
                    String name = pax.getOrDefault("path", longName != null ? longName : (prefix.isEmpty() ? "" : prefix + "/") + text(block, 0, 100));
                    TarEntry.Type kind = switch (type) {
                        case '0', '\0', '7' -> TarEntry.Type.FILE;
                        case '1' -> TarEntry.Type.HARDLINK;
                        case '2' -> TarEntry.Type.SYMLINK;
                        case '5' -> TarEntry.Type.DIR;
                        default -> TarEntry.Type.OTHER;
                    };
                    byte[] data = cursor.take(size);
                    long mtime = pax.containsKey("mtime") ? decimal(pax.get("mtime")) : number(block, 136, 12);
                    String link = pax.getOrDefault("linkpath", longLink != null ? longLink : text(block, 157, 100));
                    entries.add(new TarEntry(name.replaceFirst("^(\\./)+", ""), kind, (int) number(block, 100, 8), size, mtime, link, kind == TarEntry.Type.FILE ? data : new byte[0]));
                    pax.clear();
                    longName = null;
                    longLink = null;
                }
            }
        }
    }

    private static boolean checksumOk(byte[] block) throws IOException {
        int sum = 0;
        for (int i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? ' ' : block[i] & 0xff;
        return sum == number(block, 148, 8);
    }

    private static long number(byte[] block, int offset, int width) throws IOException {
        if ((block[offset] & 0x80) != 0) {
            long value = 0;
            for (int i = offset + 1; i < offset + width; i++) value = value << 8 | block[i] & 0xff;
            return value;
        }
        String text = text(block, offset, width).strip();
        try {
            return text.isEmpty() ? 0 : Long.parseLong(text, 8);
        } catch (NumberFormatException error) {
            throw new IOException("not a tar archive (bad number)");
        }
    }

    private static long decimal(String text) throws IOException {
        try {
            return (long) Math.floor(Double.parseDouble(text));
        } catch (NumberFormatException error) {
            throw new IOException("not a tar archive (bad pax number)");
        }
    }

    private static String text(byte[] bytes) {
        return text(bytes, 0, bytes.length);
    }

    private static String text(byte[] bytes, int offset, int width) {
        int end = offset;
        while (end < offset + width && bytes[end] != 0) end++;
        return new String(bytes, offset, end - offset, StandardCharsets.UTF_8);
    }

    private static Map<String, String> parsePax(byte[] data) throws IOException {
        Map<String, String> records = new HashMap<>();
        int offset = 0;
        while (offset < data.length) {
            int space = offset;
            while (space < data.length && data[space] != ' ') space++;
            long length = decimal(new String(data, offset, space - offset, StandardCharsets.US_ASCII));
            if (length <= space - offset + 1 || length > data.length - offset) throw new IOException("not a tar archive (bad pax record)");
            String record = new String(data, space + 1, offset + (int) length - space - 2, StandardCharsets.UTF_8);
            int equals = record.indexOf('=');
            if (equals > 0) records.put(record.substring(0, equals), record.substring(equals + 1));
            offset += (int) length;
        }
        return records;
    }
}
