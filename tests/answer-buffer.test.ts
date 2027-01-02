import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnswerBuffer } from '../src/answer-buffer.js';

const MAX = 1_000;
const line = (id: number, text = 'Réunion à Orléans') => Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, result: { text } })}\n`);

/** Every message it can give now, as the SDK reads them after each piece. */
function read(buffer: AnswerBuffer): unknown[] {
  const messages: unknown[] = [];
  for (let message = buffer.readMessage(); message; message = buffer.readMessage()) messages.push(message);
  return messages;
}
const ids = (messages: unknown[]) => messages.map((message) => (message as { id: number }).id);

describe('AnswerBuffer', () => {
  afterEach(() => vi.restoreAllMocks());

  it('gives a message once its line ends, wherever it was cut, in the middle of a letter too', () => {
    const whole = Buffer.concat([line(1), line(2)]);
    for (let at = 1; at < whole.length; at++) {
      const buffer = new AnswerBuffer(MAX);
      buffer.append(whole.subarray(0, at));
      const before = read(buffer);
      buffer.append(whole.subarray(at));
      const messages = [...before, ...read(buffer)];
      expect(ids(messages), `cut at ${at}`).toEqual([1, 2]);
      expect(messages).toContainEqual({ jsonrpc: '2.0', id: 2, result: { text: 'Réunion à Orléans' } });
    }
  });

  it('gives each message that came in one piece, and keeps the start of the next one', () => {
    const buffer = new AnswerBuffer(MAX);
    const third = line(3);
    buffer.append(Buffer.concat([line(1), Buffer.from(line(2).toString().replace('\n', '\r\n')), third.subarray(0, 9)]));
    expect(ids(read(buffer))).toEqual([1, 2]);
    expect(read(buffer)).toEqual([]);
    buffer.append(third.subarray(9));
    expect(ids(read(buffer))).toEqual([3]);
  });

  it('keeps what came after a message, when it is read late', () => {
    const buffer = new AnswerBuffer(MAX);
    for (const id of [1, 2, 3]) buffer.append(line(id));
    expect(ids(read(buffer))).toEqual([1, 2, 3]);
  });

  it('copies a long answer once, however many pieces it comes in', () => {
    const long = line(1, 'x'.repeat(50_000));
    const concat = vi.spyOn(Buffer, 'concat');
    const buffer = new AnswerBuffer(100_000);
    for (let at = 0; at < long.length; at += 100) {
      buffer.append(long.subarray(at, at + 100));
      if (at + 100 < long.length) expect(buffer.readMessage()).toBeNull();
    }
    expect(ids(read(buffer))).toEqual([1]);
    const copied = concat.mock.calls.flatMap(([pieces]) => [...pieces]).reduce((bytes, piece) => bytes + piece.length, 0);
    expect(copied).toBeLessThanOrEqual(long.length);
  });

  it('refuses what is longer than its limit, then reads on from nothing', () => {
    const buffer = new AnswerBuffer(MAX);
    buffer.append(Buffer.alloc(MAX, 'x'));
    expect(() => buffer.append(Buffer.from('x'))).toThrow(`${MAX}`);
    buffer.append(line(1));
    expect(ids(read(buffer))).toEqual([1]);
  });

  it('counts only what it still holds', () => {
    const buffer = new AnswerBuffer(MAX);
    for (let id = 1; id <= 50; id++) {
      buffer.append(line(id));
      expect(ids(read(buffer))).toEqual([id]);
    }
  });

  it('goes past a line that is no message', () => {
    const buffer = new AnswerBuffer(MAX);
    buffer.append(Buffer.concat([Buffer.from('Listening…\n'), line(1)]));
    expect(() => buffer.readMessage()).toThrow();
    expect(ids(read(buffer))).toEqual([1]);
  });
});
