/**
 * Enregistrement et rejeu JSONL : enregistre une session gRPC réelle, puis rejoue-la autant
 * de fois que nécessaire pour comparer des stratégies sur exactement les mêmes données.
 */
import { logStream } from '../shared/log-files';
import { createInterface } from 'node:readline';
import { JsonlFile } from '../6-monitoring/logger';
import type { MarketEvent } from '../types';
import type { MarketSource } from './source';

export class EventRecorder {
  private readonly out: JsonlFile;
  constructor(dir: string) {
    this.out = new JsonlFile(dir, 'events');
  }
  get file(): string {
    return this.out.path;
  }
  record(e: MarketEvent): void {
    if (e.kind !== 'tick') this.out.write(e); // les ticks sont recréés au rejeu
  }
}

export class ReplaySource implements MarketSource {
  readonly name: string;
  private stopped = false;

  constructor(private readonly file: string) {
    this.name = `rejeu ${file}`;
  }

  stop(): void {
    this.stopped = true;
  }

  async *events(): AsyncGenerator<MarketEvent> {
    const lines = createInterface({ input: logStream(this.file), crlfDelay: Infinity });
    let nextTick = 0;
    let last = 0;
    for await (const line of lines) {
      if (this.stopped) break;
      if (!line.trim()) continue;
      const e = JSON.parse(line) as MarketEvent;
      if (e.kind === 'tick') continue;
      if (nextTick === 0) nextTick = Math.ceil(e.ts / 1000) * 1000;
      if (e.ts - nextTick > 120_000) nextTick = Math.ceil((e.ts - 120_000) / 1000) * 1000; // trou : pas de rafale de ticks
      while (e.ts >= nextTick) {
        yield { kind: 'tick', ts: nextTick };
        nextTick += 1000;
      }
      last = e.ts;
      yield e;
    }
    if (last) yield { kind: 'tick', ts: nextTick };
  }
}
