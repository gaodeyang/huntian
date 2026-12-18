import { Unzip, UnzipInflate } from 'fflate';

// Only read visible document parts. Never follow embedded links, macros or relationships.
const PART = /^(?:word\/document|ppt\/slides\/slide\d+|xl\/(?:sharedStrings|worksheets\/sheet\d+))\.xml$/;

export function extractOfficeText(bytes: Uint8Array, limit: number): string {
  const parts = new Map<string, string>();
  let remaining = 12 * 1024 * 1024;
  let entries = 0;
  const zip = new Unzip(file => {
    if (++entries > 4000) throw new Error('Too many archive entries');
    if (!PART.test(file.name)) return;
    const decoder = new TextDecoder();
    let xml = '';
    file.ondata = (err, chunk, final) => {
      if (err) throw err;
      remaining -= chunk.length;
      if (remaining < 0) throw new Error('Document exceeds the XML limit');
      xml += decoder.decode(chunk, { stream: !final });
      if (final) parts.set(file.name, xml);
    };
    file.start();
  });
  zip.register(UnzipInflate);
  for (let i = 0; i < bytes.length; i += 4096) {
    zip.push(bytes.subarray(i, i + 4096), i + 4096 >= bytes.length);
  }
  const strings: string[] = [];
  let result = '';
  const names = [...parts.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  for (const name of names) {
    const xml = parts.get(name)!;
    if (/<!DOCTYPE/i.test(xml)) throw new Error('Unsupported XML declaration');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.querySelector('parsererror')) throw new Error('Invalid Office document');
    const elements = (root: Element | Document, tag: string) => Array.from(root.getElementsByTagNameNS('*', tag));
    const text = (node: Element) => elements(node, 't').map(t => t.textContent).join('');
    if (name === 'xl/sharedStrings.xml') {
      for (const item of elements(doc, 'si')) strings.push(text(item));
      continue;
    }
    const sheet = name.startsWith('xl/');
    result += `\n[${name}]\n`;
    for (const row of elements(doc, sheet ? 'row' : 'p')) {
      if (!sheet) result += text(row) + '\n';
      else {
        for (const cell of elements(row, 'c')) {
          const value = elements(cell, 'v')[0]?.textContent ?? text(cell);
          const display = cell.getAttribute('t') === 's' ? strings[Number(value)] ?? '' : value;
          result += `${cell.getAttribute('r') ?? ''}:${display}\t`;
          if (result.length > limit) break;
        }
        result += '\n';
      }
      if (result.length > limit) return result.slice(0, limit + 1);
    }
  }
  if (!result.replace(/^\[.*\]$/gm, '').trim()) throw new Error('No readable Office text');
  return result;
}
