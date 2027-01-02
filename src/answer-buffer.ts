import { deserializeMessage, ReadBuffer } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/**
 * Gathers what a server writes, as the SDK's own buffer does, without copying all that came before at each new piece: a
 * file of 20 MiB comes in more than 400 pieces, and putting them together that way took 1.8 GiB of memory.
 */
export class AnswerBuffer extends ReadBuffer {
  private pieces: Buffer[] = [];
  private size = 0;
  /** how many of the first pieces are known to end no line */
  private searched = 0;

  constructor(private readonly max: number) {
    super();
  }

  override append(piece: Buffer): void {
    if (this.size + piece.length > this.max) {
      this.clear();
      throw new Error(`The server sent an answer of more than ${this.max} bytes`);
    }
    this.pieces.push(piece);
    this.size += piece.length;
  }

  override readMessage(): JSONRPCMessage | null {
    for (; this.searched < this.pieces.length; this.searched++) {
      const piece = this.pieces[this.searched];
      const end = piece.indexOf('\n');
      if (end === -1) continue;
      const line = Buffer.concat([...this.pieces.slice(0, this.searched), piece.subarray(0, end)]);
      this.pieces = [piece.subarray(end + 1), ...this.pieces.slice(this.searched + 1)];
      this.size -= line.length + 1;
      this.searched = 0;
      return deserializeMessage(line.toString());
    }
    return null;
  }

  override clear(): void {
    this.pieces = [];
    this.size = 0;
    this.searched = 0;
  }
}
