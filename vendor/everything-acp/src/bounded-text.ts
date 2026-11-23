/** Counts the UTF-8 bytes of the joined text without rescanning earlier chunks. */
export class BoundedText {
  private value = '';
  private bytes = 0;
  private endsHigh = false;

  constructor(private readonly limit: number) {}
  get text(): string { return this.value; }

  append(chunk: string): boolean {
    if (!chunk.length) return true;
    const first = chunk.charCodeAt(0);
    // Two unpaired UTF-16 surrogates cost three bytes each; together they cost four.
    const joinsPair = this.endsHigh && first >= 0xdc00 && first <= 0xdfff;
    const bytes = this.bytes + Buffer.byteLength(chunk) - (joinsPair ? 2 : 0);
    if (bytes > this.limit) return false;
    const last = chunk.charCodeAt(chunk.length - 1);
    this.endsHigh = last >= 0xd800 && last <= 0xdbff;
    this.bytes = bytes;
    this.value += chunk;
    return true;
  }
}
