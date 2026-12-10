/**
 * The vCLU log (TODO.md 2.3): firmware levels (1 error … 4 debug, ESP_LOG), a tag per service, a
 * history ring buffer sized in bytes like CLU_TELNET_HISTORY (replayed to telnet / MCP clients),
 * and sinks (console by default; telnet, MQTT and MCP add theirs).
 */

/** Firmware log levels (__clu.log, ESP_LOG). */
export const LogLevel = { error: 1, warning: 2, info: 3, debug: 4 } as const;
export type LogLevelValue = (typeof LogLevel)[keyof typeof LogLevel];

/** Firmware CLU_TELNET_HISTORY default. */
export const DEFAULT_HISTORY_BYTES = 8192;

export interface LogEntry {
  level: LogLevelValue;
  tag: string;
  text: string;
  /** Wall clock, milliseconds since the epoch. */
  timestampMilliseconds: number;
}

export type LogSink = (entry: LogEntry) => void;

export interface LoggerOptions {
  /** Entries above it (less severe) are dropped. Default: info. */
  level?: LogLevelValue;
  /** History size; the oldest entries go first. Default: DEFAULT_HISTORY_BYTES. */
  historyBytes?: number;
  /** Default: consoleSink. Pass [] for none. */
  sinks?: LogSink[];
  /** Timestamp source (the virtual clock). Default: Date.now. */
  wallMilliseconds?: () => number;
}

/** One service's view of the Logger: the tag is fixed. */
export interface TaggedLogger {
  error(text: string): void;
  warning(text: string): void;
  info(text: string): void;
  debug(text: string): void;
}

export class Logger {
  level: LogLevelValue;
  private readonly _historyBytesLimit: number;
  private readonly _history: { entry: LogEntry; sizeBytes: number }[] = [];
  private _historyBytes = 0;
  private readonly _sinks: Set<LogSink>;
  private readonly _wallMilliseconds: () => number;

  constructor(options: LoggerOptions = {}) {
    this.level = options.level ?? LogLevel.info;
    this._historyBytesLimit = options.historyBytes ?? DEFAULT_HISTORY_BYTES;
    this._sinks = new Set(options.sinks ?? [consoleSink]);
    this._wallMilliseconds = options.wallMilliseconds ?? Date.now;
  }

  tagged(tag: string): TaggedLogger {
    return {
      error: (text) => this.log(LogLevel.error, tag, text),
      warning: (text) => this.log(LogLevel.warning, tag, text),
      info: (text) => this.log(LogLevel.info, tag, text),
      debug: (text) => this.log(LogLevel.debug, tag, text),
    };
  }

  log(level: LogLevelValue, tag: string, text: string): void {
    if (level > this.level) return;
    const entry: LogEntry = { level, tag, text, timestampMilliseconds: this._wallMilliseconds() };
    this._remember(entry);
    for (const sink of this._sinks) {
      try {
        sink(entry);
      } catch {
        // A failing sink (closed socket, …) must not stop the others or the caller.
      }
    }
  }

  /** Adds a sink; returns the function that removes it. */
  addSink(sink: LogSink): () => void {
    this._sinks.add(sink);
    return () => this._sinks.delete(sink);
  }

  /** Remembered entries, oldest first. */
  history(): LogEntry[] {
    return this._history.map(({ entry }) => entry);
  }

  private _remember(entry: LogEntry): void {
    const sizeBytes = Buffer.byteLength(formatLogEntry(entry)) + 1; // + newline, as the telnet ring
    this._history.push({ entry, sizeBytes });
    this._historyBytes += sizeBytes;
    while (this._historyBytes > this._historyBytesLimit && this._history.length > 0) {
      this._historyBytes -= this._history.shift()!.sizeBytes;
    }
  }
}

/** ESP_LOG style without the timestamp: `I tag: text`. */
export function formatLogEntry(entry: LogEntry): string {
  return `${LEVEL_LETTERS[entry.level]} ${entry.tag}: ${entry.text}`;
}

export function consoleSink(entry: LogEntry): void {
  const line = `[${entry.tag}] ${entry.text}`;
  if (entry.level === LogLevel.error) console.error(line);
  else if (entry.level === LogLevel.warning) console.warn(line);
  else if (entry.level === LogLevel.debug) console.debug(line);
  else console.info(line);
}

const LEVEL_LETTERS: Record<LogLevelValue, string> = { 1: 'E', 2: 'W', 3: 'I', 4: 'D' };
