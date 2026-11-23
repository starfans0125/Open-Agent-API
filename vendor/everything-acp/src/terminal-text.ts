import { AdapterError } from './types.js';

type State = 'text' | 'escape' | 'intermediate' | 'csi' | 'csi-intermediate' | 'osc-start' | 'palette' | 'osc' | 'opaque' | 'terminator';
const invalidControl = () => new AdapterError('invalid_output', 'Incomplete or unsupported terminal control sequence.');

/** Projects line-oriented terminal text; it does not emulate a screen or retain control-string payloads. */
export class TerminalText {
  private state: State = 'text';
  private paletteDigits = 0;
  private pendingCR = false;
  constructor(private readonly normalizeCRLF = false) {}

  write(chunk: string): string {
    const control = /[\x07\x1b\x90\x98\x9b-\x9f]/g;
    let visible = '';
    for (let i = 0; i < chunk.length;) {
      if (this.state === 'text') {
        control.lastIndex = i;
        const hit = control.exec(chunk);
        if (!hit) { visible += chunk.slice(i); break; }
        visible += chunk.slice(i, hit.index); i = control.lastIndex;
        switch (hit[0]) {
          case '\x1b': this.state = 'escape'; break;
          case '\x9b': this.state = 'csi'; break;
          case '\x9d': this.state = 'osc'; break;
          case '\x90': case '\x98': case '\x9e': case '\x9f': this.state = 'opaque'; break;
        }
        continue;
      }
      const c = chunk[i++]!;
      if (c === '\x18' || c === '\x1a') { this.state = 'text'; continue; }
      if (this.state === 'osc-start') {
        if (c === 'R') { this.state = 'text'; continue; }
        if (c === 'P') { this.state = 'palette'; this.paletteDigits = 0; continue; }
        this.state = 'osc';
      }
      if (this.state === 'palette') {
        if (/[0-9a-f]/i.test(c)) { if (++this.paletteDigits === 7) this.state = 'text'; continue; }
        this.state = 'osc';
      }
      if (this.state === 'osc' || this.state === 'opaque') {
        if (c === '\x9c' || (c === '\x07' && this.state === 'osc')) this.state = 'text';
        else if (c === '\x1b') this.state = 'terminator';
        else if (c >= '\x80' && c <= '\x9f') throw invalidControl();
        continue;
      }
      if (this.state === 'terminator') {
        if (c !== '\\') throw invalidControl();
        this.state = 'text'; continue;
      }
      if (c === '\x1b') { this.state = 'escape'; continue; }
      if (this.state === 'escape') {
        if (c === '[') this.state = 'csi';
        else if (c === ']') this.state = 'osc-start';
        else if ('PX^_k'.includes(c)) this.state = 'opaque';
        else if (c >= ' ' && c <= '/') this.state = 'intermediate';
        else if (c >= '0' && c <= '~') this.state = 'text';
        else throw invalidControl();
      } else if (this.state === 'csi' || this.state === 'csi-intermediate') {
        if (c >= '@' && c <= '~') this.state = 'text';
        else if (c >= ' ' && c <= '/') this.state = 'csi-intermediate';
        else if (this.state !== 'csi' || c < '0' || c > '?') throw invalidControl();
      } else if (c >= '0' && c <= '~') this.state = 'text';
      else if (c < ' ' || c > '/') throw invalidControl();
    }
    if (!this.normalizeCRLF || !visible) return visible;
    if (this.pendingCR) visible = '\r' + visible;
    this.pendingCR = visible.endsWith('\r');
    return (this.pendingCR ? visible.slice(0, -1) : visible).replace(/\r\n/g, '\n');
  }

  end(): string {
    if (this.state !== 'text') throw invalidControl();
    const tail = this.pendingCR ? '\r' : '';
    this.pendingCR = false;
    return tail;
  }
}
