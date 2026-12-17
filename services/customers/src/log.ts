/**
 * The customer database's only logger. Log lines go to Cloud Logging, which
 * more people can read than the customer data, so a line can carry only:
 * a fixed event name, counts and flags, and a few enum-like labels. Any other
 * string is refused (replaced by "[refused]"), and error messages are
 * scrubbed of anything that looks like an email, phone number or name.
 * services/customers/src/log.test.ts checks that no demo contact details get
 * through.
 */
export type LogValue = number | boolean | null;
/** Labels allowed as strings: lowercase identifiers only (source names, steps, rule names). */
const LABEL = /^[a-z][a-z0-9_.:-]{0,40}$/;
const LABEL_FIELDS = new Set(["source", "step", "rule", "status", "job", "table", "column", "route"]);

export interface LogFields {
  [field: string]: LogValue | string | undefined;
}

type Sink = (line: string, severity: "INFO" | "WARNING" | "ERROR") => void;
const consoleSink: Sink = (line, severity) => (severity === "ERROR" ? console.error(line) : console.log(line));

function safeFields(fields: LogFields | undefined): Record<string, LogValue | string> {
  const out: Record<string, LogValue | string> = {};
  for (const [k, v] of Object.entries(fields ?? {})) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(k) || v === undefined) continue;
    if (typeof v === "string") out[k] = LABEL_FIELDS.has(k) && LABEL.test(v) ? v : "[refused]";
    else if (typeof v === "number") out[k] = Number.isFinite(v) ? v : null;
    else if (typeof v === "boolean" || v === null) out[k] = v;
    else out[k] = "[refused]"; // objects and arrays can hold anything
  }
  return out;
}

/** Remove anything that could be personal from an error message, and shorten it. */
export function scrubMessage(message: string): string {
  return message
    .replace(/[^\s"'<>(),;]+@[^\s"'<>(),;]+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{6,}\d/g, "[number]")
    .replace(/"[^"]*"|'[^']*'/g, "[text]")
    .replace(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+/g, "[words]")
    .slice(0, 300);
}

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, err: unknown, fields?: LogFields): void;
}

export function makeLogger(sink: Sink = consoleSink): Logger {
  const emit = (severity: "INFO" | "WARNING" | "ERROR", event: string, fields?: LogFields, extra?: Record<string, string>) => {
    const name = LABEL.test(event.replace(/ /g, "_")) ? event : "[refused]";
    sink(JSON.stringify({ severity, message: name, ...safeFields(fields), ...extra, time: new Date().toISOString() }), severity);
  };
  return {
    info: (e, f) => emit("INFO", e, f),
    warn: (e, f) => emit("WARNING", e, f),
    error: (e, err, f) => {
      const name = err instanceof Error && LABEL.test(err.name.toLowerCase()) ? err.name : "Error";
      const msg = err instanceof Error ? err.message : String(err);
      emit("ERROR", e, f, { error: name, detail: scrubMessage(msg) });
    },
  };
}
