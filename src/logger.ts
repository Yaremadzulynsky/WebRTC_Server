import dayjs from 'dayjs';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  message: string;
  context?: Record<string, unknown>;
}

export class Logger {
  private readonly buffer: LogEntry[] = [];
  constructor(private readonly maxEntries = 1000) {}

  log(level: LogLevel, message: string, context?: Record<string, unknown>): void {
    const entry: LogEntry = {
      timestamp: dayjs().toISOString(),
      level,
      message,
    };

    if (context && Object.keys(context).length > 0) {
      entry.context = context;
    }

    this.buffer.push(entry);
    if (this.buffer.length > this.maxEntries) {
      this.buffer.shift();
    }

    const serializedContext = entry.context ? ` ${JSON.stringify(entry.context)}` : '';
    switch (level) {
      case 'debug':
        console.debug(`[${entry.timestamp}] [DEBUG] ${message}${serializedContext}`);
        break;
      case 'info':
        console.info(`[${entry.timestamp}] [INFO] ${message}${serializedContext}`);
        break;
      case 'warn':
        console.warn(`[${entry.timestamp}] [WARN] ${message}${serializedContext}`);
        break;
      case 'error':
        console.error(`[${entry.timestamp}] [ERROR] ${message}${serializedContext}`);
        break;
      default:
        console.log(`[${entry.timestamp}] [INFO] ${message}${serializedContext}`);
    }
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.log('info', message, context);
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.log('warn', message, context);
  }

  error(message: string, context?: Record<string, unknown>): void {
    this.log('error', message, context);
  }

  debug(message: string, context?: Record<string, unknown>): void {
    this.log('debug', message, context);
  }

  getEntries(): LogEntry[] {
    return [...this.buffer];
  }
}

export const serverLogger = new Logger();
