import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export type Level = 'debug' | 'info' | 'warn' | 'error' | 'silent';
export const LEVELS: readonly Level[] = ['debug', 'info', 'warn', 'error', 'silent'];
const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

/** ISO 8601 à la milliseconde. */
export const iso = (ts = Date.now()): string => new Date(ts).toISOString();
export const stamp = (): string => iso().replace(/[:.]/g, '-');

/** Fichier JSONL : une ligne JSON par enregistrement. */
export class JsonlFile {
  readonly path: string;
  constructor(dir: string, prefix: string) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, `${prefix}-${stamp()}.jsonl`);
  }
  write(record: object): void {
    appendFileSync(this.path, JSON.stringify(record) + '\n');
  }
}

export class Logger {
  constructor(
    private readonly level: Level = 'info',
    private readonly scope = '',
    private readonly file?: JsonlFile,
  ) {}

  child(scope: string): Logger {
    return new Logger(this.level, this.scope ? `${this.scope}:${scope}` : scope, this.file);
  }

  debug(msg: string, data?: object): void {
    this.log('debug', msg, data);
  }
  info(msg: string, data?: object): void {
    this.log('info', msg, data);
  }
  warn(msg: string, data?: object): void {
    this.log('warn', msg, data);
  }
  error(msg: string, data?: object): void {
    this.log('error', msg, data);
  }

  private log(level: Level, msg: string, data?: object): void {
    if (RANK[level] < RANK[this.level]) return;
    const ts = iso();
    this.file?.write({ ts, level, scope: this.scope, msg, ...data });
    const tail = data && Object.keys(data).length > 0 ? ' ' + JSON.stringify(data) : '';
    const line = `${ts} ${level.toUpperCase().padEnd(5)} ${this.scope ? `[${this.scope}] ` : ''}${msg}${tail}`;
    if (level === 'warn' || level === 'error') console.error(line);
    else console.log(line);
  }
}
