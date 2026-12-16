import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export type Message = { role: 'user' | 'assistant'; content: string };
const MAX_MESSAGES = 12;
const MAX_HISTORY_BYTES = 2400;
const MAX_FILE_BYTES = 65536;

export function boundHistory(messages: Message[]): Message[] {
  const kept = messages.slice(-MAX_MESSAGES);
  while (kept.length > 2 && Buffer.byteLength(JSON.stringify(kept), 'utf8') > MAX_HISTORY_BYTES) kept.splice(0, 2);
  if (Buffer.byteLength(JSON.stringify(kept), 'utf8') > MAX_HISTORY_BYTES) return [];
  return kept;
}

export class ConversationMemory {
  constructor(private readonly file: string) {}
  read(): Message[] {
    let raw: Buffer;
    try { raw = readFileSync(this.file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    if (raw.length > MAX_FILE_BYTES) throw new Error('Memory file exceeds limit');
    const value: unknown = JSON.parse(raw.toString('utf8'));
    if (!Array.isArray(value) || value.length % 2 !== 0 || value.length > MAX_MESSAGES ||
      !value.every((m, i) => m && m.role === (i % 2 === 0 ? 'user' : 'assistant') && typeof m.content === 'string' && m.content.length <= 4000)) throw new Error('Invalid memory file');
    return value.map(m => ({ role: m.role, content: m.content }));
  }
  append(history: Message[], question: string, answer: string) {
    const next = [...history, { role: 'user' as const, content: question }, { role: 'assistant' as const, content: answer.slice(0, 4000) }].slice(-MAX_MESSAGES);
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify(next), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      renameSync(temp, this.file);
    } finally { rmSync(temp, { force: true }); }
  }
  clear() { rmSync(this.file, { force: true }); }
}
