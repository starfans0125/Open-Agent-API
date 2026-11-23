import { TerminalText } from './terminal-text.js';

export interface HelpDeclaration { stream: 'stdout' | 'stderr'; line: number; syntax: string }
interface Row { declaration: HelpDeclaration; description: string }
interface Line { indent: number; text: string; line: number }
type Section = 'commands' | 'options' | 'intro' | 'other';

export function helpInterface(stdout: string, stderr: string) {
  const commands = new Map<string,Row>(), options = new Map<string,Row>();
  const intro: string[] = [];
  let subcommand: Row | undefined, flag: { name:string; row:Row } | undefined;
  for (const stream of ['stdout','stderr'] as const) {
    const filter = new TerminalText(true);
    let visible: string;
    try { visible = filter.write(stream === 'stdout' ? stdout : stderr) + filter.end(); }
    catch { continue; } // A damaged stream is not evidence of a usable entrypoint.
    const lines: Line[] = [];
    let margin = Infinity;
    for (const [index,raw] of visible.split('\n').entries()) {
      const text = raw.trim(); if (!text) continue;
      const indent = raw.match(/^[ \t]*/)![0].replace(/\t/g,'        ').length;
      margin = Math.min(margin,indent);
      lines.push({indent,text,line:index+1});
    }
    // Retain compact, headerless flag tables, but not flags embedded in a paragraph.
    const headerless = lines.length > 0 && margin > 0 && lines.every(l => l.indent === margin && /^-[\w-]/.test(l.text));
    let section: Section = headerless ? 'options' : 'intro';
    let rows: Line[] = [];
    const flush = () => {
      if (!rows.length) return;
      const columns = new Set<number>();
      let left = Infinity;
      for (const l of rows) left = Math.min(left,l.indent);
      columns.add(left);
      if (section === 'options') {
        for (const l of rows) {
          const alias = l.indent === left && l.text.match(/^-[\w],? +(?=--)/);
          if (alias) columns.add(left+alias[0].length);
        }
      }
      let previous: Row | undefined;
      for (const l of rows) {
        if (!columns.has(l.indent)) {
          if (previous) previous.description += '\n' + l.text;
          continue;
        }
        const syntax = l.text.split(/ {2,}|\t/,1)[0]!;
        const row = { declaration:{stream,line:l.line,syntax}, description:l.text.slice(syntax.length).trimStart() };
        previous = row;
        if (section === 'commands') {
          const name = syntax.split(' ',1)[0]!;
          if (!/^[\w-]+$/.test(name)) continue;
          if (!commands.has(name)) commands.set(name,row);
          if (/^acp(?: \[options\])?$/i.test(syntax) && name === 'acp') subcommand ??= row;
        } else if (section === 'options' && syntax.startsWith('-')) {
          const names = syntax.split(/[ ,|=]+/);
          for (const name of names) if (/^--[\w-]+$/.test(name) && !options.has(name)) options.set(name,row);
          const name = names.find(n => n === '--acp' || n === '--experimental-acp');
          if (name && !syntax.includes('=') && names.every(n => /^--?[\w-]+$/.test(n))) flag ??= {name,row};
        }
      }
      rows = [];
    };
    for (const l of lines) {
      if (!headerless && l.indent === margin) {
        const heading = l.text.match(/^([\w][\w ()/-]{0,64}):(?:\s|$)/)?.[1] ??
          (/^(?:commands|subcommands|options|flags|examples|troubleshooting|notes)$/i.test(l.text) ? l.text : undefined);
        if (heading) {
          flush();
          section = /^(?:available )?(?:sub)?commands$/i.test(heading) ? 'commands'
            : /^(?:(?:global|available) )?(?:flags|options)$/i.test(heading) ? 'options'
            : /^usage$/i.test(heading) ? 'intro' : 'other';
          if (section === 'intro') intro.push(l.text);
          continue;
        }
        if (section === 'commands' || section === 'options') { flush(); section = 'other'; }
      }
      if (section === 'intro') intro.push(l.text);
      else if (section !== 'other') rows.push(l);
    }
    flush();
  }
  return { commands, intro:intro.join('\n'), direct:subcommand ? {name:'acp',row:subcommand} : flag,
    claude: intro.some(s => /^Claude Code\b/.test(s)) &&
      ['--input-format','--output-format'].every(name => /\bstream-json\b/.test(options.get(name)?.description ?? '')) };
}
