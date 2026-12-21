package ru.itmo.reporting;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;

/**
 * Small internal HTTP sidecar around JasperReports Library.
 * Only endpoint that matters: POST /render {template, format, parameters, rows}.
 * Not published outside the docker network; backend is the only caller.
 */
public final class ReportServer {
    private static final int MAX_BODY_BYTES = 5 * 1024 * 1024;
    private static final ObjectMapper MAPPER = new ObjectMapper();

    private ReportServer() {}

    public static void main(String[] args) throws Exception {
        int port = Integer.parseInt(System.getenv().getOrDefault("REPORT_PORT", "8086"));
        HttpServer server = HttpServer.create(new InetSocketAddress("0.0.0.0", port), 0);
        server.createContext("/health", ReportServer::handleHealth);
        server.createContext("/render", ReportServer::handleRender);
        server.setExecutor(Executors.newFixedThreadPool(4));
        server.start();
        log("info", "reports-service started on port " + port);
    }

    private static void handleHealth(HttpExchange exchange) throws IOException {
        if (!"GET".equalsIgnoreCase(exchange.getRequestMethod())) {
            sendJson(exchange, 405, Map.of("error", "Method not allowed"));
            return;
        }
        sendJson(exchange, 200, Map.of("status", "UP", "engine", "JasperReports Library 6.21.3"));
    }

    private static void handleRender(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            sendJson(exchange, 405, Map.of("error", "Method not allowed"));
            return;
        }
        String traceId = exchange.getRequestHeaders().getFirst("X-Trace-Id");
        try {
            byte[] body = readBody(exchange.getRequestBody());
            JsonNode root = MAPPER.readTree(body);
            String template = text(root, "template");
            String format = text(root, "format");
            if (!ReportRenderer.supportsTemplate(template)) {
                sendJson(exchange, 400, Map.of("error", "Unknown template: " + template));
                return;
            }
            if (!ReportRenderer.supportsFormat(format)) {
                sendJson(exchange, 400, Map.of("error", "Unsupported format: " + format));
                return;
            }

            Map<String, Object> parameters = toStringMap(root.get("parameters"));
            List<Map<String, Object>> rows = toRows(root.get("rows"));

            ReportRenderer.Rendered rendered = ReportRenderer.render(template, format, parameters, rows);
            String filename = template + "_" + Instant.now().toEpochMilli() + "." + rendered.extension();

            exchange.getResponseHeaders().set("Content-Type", rendered.contentType());
            exchange.getResponseHeaders().set("Content-Disposition", "attachment; filename=\"" + filename + "\"");
            exchange.getResponseHeaders().set("X-Report-Filename", filename);
            exchange.sendResponseHeaders(200, rendered.body().length);
            try (OutputStream out = exchange.getResponseBody()) {
                out.write(rendered.body());
            }
            log("info", "rendered template=" + template + " format=" + format + " rows=" + rows.size()
                + " bytes=" + rendered.body().length, traceId);
        } catch (IllegalArgumentException error) {
            log("warn", "bad render request: " + error.getMessage(), traceId);
            sendJson(exchange, 400, Map.of("error", error.getMessage()));
        } catch (Exception error) {
            log("error", "render failed: " + error.getClass().getSimpleName() + ": " + error.getMessage(), traceId);
            sendJson(exchange, 500, Map.of("error", "Report rendering failed"));
        }
    }

    private static byte[] readBody(InputStream input) throws IOException {
        byte[] bytes = input.readAllBytes();
        if (bytes.length > MAX_BODY_BYTES) {
            throw new IllegalArgumentException("Request body is too large");
        }
        if (bytes.length == 0) {
            throw new IllegalArgumentException("Request body is empty");
        }
        return bytes;
    }

    private static String text(JsonNode root, String field) {
        JsonNode node = root.get(field);
        if (node == null || !node.isTextual() || node.asText().isBlank()) {
            throw new IllegalArgumentException("Field '" + field + "' is required");
        }
        return node.asText();
    }

    private static Map<String, Object> toStringMap(JsonNode node) {
        Map<String, Object> result = new LinkedHashMap<>();
        if (node == null || !node.isObject()) {
            return result;
        }
        node.fields().forEachRemaining(entry -> {
            JsonNode value = entry.getValue();
            result.put(entry.getKey(), value == null || value.isNull() ? "" : value.asText());
        });
        return result;
    }

    private static List<Map<String, Object>> toRows(JsonNode node) {
        List<Map<String, Object>> rows = new ArrayList<>();
        if (node == null || !node.isArray()) {
            return rows;
        }
        for (JsonNode item : node) {
            rows.add(toStringMap(item));
        }
        return rows;
    }

    private static void sendJson(HttpExchange exchange, int status, Map<String, ?> payload) throws IOException {
        byte[] body = MAPPER.writeValueAsBytes(payload);
        exchange.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        exchange.sendResponseHeaders(status, body.length);
        try (OutputStream out = exchange.getResponseBody()) {
            out.write(body);
        }
    }

    private static void log(String level, String message) {
        log(level, message, null);
    }

    private static void log(String level, String message, String traceId) {
        StringBuilder line = new StringBuilder("{\"timestamp\":\"").append(Instant.now())
            .append("\",\"level\":\"").append(level)
            .append("\",\"service\":\"reports\"");
        if (traceId != null && !traceId.isBlank()) {
            line.append(",\"trace_id\":\"").append(traceId.replace("\"", "'")).append("\"");
        }
        line.append(",\"message\":\"").append(message.replace("\"", "'")).append("\"}");
        System.out.println(line);
    }
}
