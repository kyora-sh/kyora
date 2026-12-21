package sh.kyora.sdk;

import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.JsonGenerator;
import com.fasterxml.jackson.core.JsonParser;
import com.fasterxml.jackson.core.JsonToken;
import com.fasterxml.jackson.core.StreamReadConstraints;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** JSON text to and from plain Java values, which are unmodifiable when read. */
final class Json {
    private static final JsonFactory FACTORY = JsonFactory.builder()
            .streamReadConstraints(StreamReadConstraints.builder().maxStringLength(Integer.MAX_VALUE).build())
            .build();

    private Json() {}

    static byte[] write(Object value) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (JsonGenerator generator = FACTORY.createGenerator(out)) {
            write(generator, KyoraModel.encode(value));
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
        return out.toByteArray();
    }

    private static void write(JsonGenerator out, Object value) throws IOException {
        if (value == null) out.writeNull();
        else if (value instanceof String text) out.writeString(text);
        else if (value instanceof Boolean flag) out.writeBoolean(flag);
        else if (value instanceof Long number) out.writeNumber(number);
        else if (value instanceof BigInteger number) out.writeNumber(number);
        else if (value instanceof Double number) out.writeNumber(number);
        else if (value instanceof List<?> items) {
            out.writeStartArray();
            for (Object item : items) write(out, item);
            out.writeEndArray();
        } else {
            out.writeStartObject();
            for (Map.Entry<?, ?> entry : ((Map<?, ?>) value).entrySet()) {
                out.writeFieldName((String) entry.getKey());
                write(out, entry.getValue());
            }
            out.writeEndObject();
        }
    }

    /** the one value of a text; anything else is an IOException */
    static Object parse(byte[] text, int offset, int length) throws IOException {
        try (JsonParser parser = FACTORY.createParser(text, offset, length)) {
            JsonToken token = parser.nextToken();
            if (token == null) throw new IOException("no JSON");
            Object value = read(parser, token);
            if (parser.nextToken() != null) throw new IOException("more than one JSON value");
            return value;
        }
    }

    static Object parse(byte[] text) throws IOException {
        return parse(text, 0, text.length);
    }

    private static Object read(JsonParser parser, JsonToken token) throws IOException {
        switch (token) {
            case START_OBJECT -> {
                Map<String, Object> out = new LinkedHashMap<>();
                while (parser.nextToken() != JsonToken.END_OBJECT) {
                    String name = parser.currentName();
                    out.put(name, read(parser, parser.nextToken()));
                }
                return Collections.unmodifiableMap(out);
            }
            case START_ARRAY -> {
                List<Object> out = new ArrayList<>();
                for (JsonToken item = parser.nextToken(); item != JsonToken.END_ARRAY; item = parser.nextToken()) out.add(read(parser, item));
                return Collections.unmodifiableList(out);
            }
            case VALUE_STRING -> {
                return parser.getText();
            }
            case VALUE_NUMBER_INT -> {
                Number number = parser.getNumberValue();
                return number instanceof BigInteger ? number : (Object) number.longValue();
            }
            case VALUE_NUMBER_FLOAT -> {
                return parser.getDoubleValue();
            }
            case VALUE_TRUE -> {
                return true;
            }
            case VALUE_FALSE -> {
                return false;
            }
            case VALUE_NULL -> {
                return null;
            }
            default -> throw new IOException("not JSON");
        }
    }
}
