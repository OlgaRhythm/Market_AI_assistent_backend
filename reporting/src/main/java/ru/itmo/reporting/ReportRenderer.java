package ru.itmo.reporting;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import net.sf.jasperreports.engine.JasperCompileManager;
import net.sf.jasperreports.engine.JasperExportManager;
import net.sf.jasperreports.engine.JasperFillManager;
import net.sf.jasperreports.engine.JasperPrint;
import net.sf.jasperreports.engine.JasperReport;
import net.sf.jasperreports.engine.data.JRMapCollectionDataSource;
import net.sf.jasperreports.engine.export.JRCsvMetadataExporter;
import net.sf.jasperreports.export.SimpleCsvMetadataExporterConfiguration;
import net.sf.jasperreports.export.SimpleCsvMetadataReportConfiguration;
import net.sf.jasperreports.export.SimpleExporterInput;
import net.sf.jasperreports.export.SimpleWriterExporterOutput;

/** Stateless JasperReports renderer: template + JSON-like parameters/rows -> PDF / CSV bytes. */
public final class ReportRenderer {
    public record Rendered(byte[] body, String contentType, String extension) {}

    private static final Map<String, String> TEMPLATES = Map.of(
        "support-activity", "/reports/support_activity.jrxml",
        "escalations", "/reports/escalations.jrxml"
    );
    private static final Map<String, JasperReport> COMPILED = new ConcurrentHashMap<>();

    private ReportRenderer() {}

    public static boolean supportsTemplate(String template) {
        return template != null && TEMPLATES.containsKey(template);
    }

    public static boolean supportsFormat(String format) {
        return "pdf".equals(format) || "csv".equals(format);
    }

    public static Rendered render(
        String template,
        String format,
        Map<String, Object> parameters,
        List<Map<String, Object>> rows
    ) throws Exception {
        if (!supportsTemplate(template)) {
            throw new IllegalArgumentException("Unknown report template: " + template);
        }
        if (!supportsFormat(format)) {
            throw new IllegalArgumentException("Unsupported format: " + format);
        }

        JasperReport report = compile(template);
        Collection<Map<String, ?>> data = new java.util.ArrayList<>(rows);
        JasperPrint print = JasperFillManager.fillReport(
            report,
            parameters,
            new JRMapCollectionDataSource(data)
        );

        if ("pdf".equals(format)) {
            byte[] pdf = JasperExportManager.exportReportToPdf(print);
            return new Rendered(pdf, "application/pdf", "pdf");
        }

        byte[] csv = exportCsv(print);
        return new Rendered(csv, "text/csv; charset=utf-8", "csv");
    }

    private static JasperReport compile(String template) throws Exception {
        JasperReport cached = COMPILED.get(template);
        if (cached != null) {
            return cached;
        }
        synchronized (COMPILED) {
            cached = COMPILED.get(template);
            if (cached != null) {
                return cached;
            }
            String resource = TEMPLATES.get(template);
            try (InputStream in = ReportRenderer.class.getResourceAsStream(resource)) {
                if (in == null) {
                    throw new IllegalStateException("Template resource not found: " + resource);
                }
                JasperReport compiled = JasperCompileManager.compileReport(in);
                COMPILED.put(template, compiled);
                return compiled;
            }
        }
    }

    private static byte[] exportCsv(JasperPrint print) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();

        // Metadata exporter writes only the detail cells tagged with CSV column names,
        // so the CSV stays a clean table instead of repeating PDF titles/summary lines.
        SimpleCsvMetadataReportConfiguration reportConfiguration = new SimpleCsvMetadataReportConfiguration();
        reportConfiguration.setWriteHeader(true);

        SimpleCsvMetadataExporterConfiguration exporterConfiguration = new SimpleCsvMetadataExporterConfiguration();
        exporterConfiguration.setFieldDelimiter(",");
        exporterConfiguration.setRecordDelimiter("\r\n");
        exporterConfiguration.setWriteBOM(true);
        // Protect spreadsheets from CSV formula injection in user-provided message snippets.
        exporterConfiguration.setEscapeFormula(true);

        JRCsvMetadataExporter exporter = new JRCsvMetadataExporter();
        exporter.setExporterInput(new SimpleExporterInput(print));
        exporter.setExporterOutput(new SimpleWriterExporterOutput(out, "UTF-8"));
        exporter.setConfiguration(reportConfiguration);
        exporter.setConfiguration(exporterConfiguration);
        exporter.exportReport();

        byte[] bytes = out.toByteArray();
        // UTF-8 BOM for Excel compatibility (in case the exporter did not write it).
        byte[] bom = new byte[]{(byte) 0xEF, (byte) 0xBB, (byte) 0xBF};
        boolean hasBom = bytes.length >= 3
            && bytes[0] == bom[0] && bytes[1] == bom[1] && bytes[2] == bom[2];
        if (hasBom) {
            return bytes;
        }
        byte[] withBom = new byte[bom.length + bytes.length];
        System.arraycopy(bom, 0, withBom, 0, bom.length);
        System.arraycopy(bytes, 0, withBom, bom.length, bytes.length);
        return withBom;
    }
}
