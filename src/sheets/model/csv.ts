/**
 * Grove Sheets — CSV / TSV helpers for import, export and clipboard interop.
 */

/** RFC-4180-ish CSV parser with quote support; auto-detects , or ; delimiter. */
export function parseCsv(text: string, delimiter?: string): string[][] {
  const delim = delimiter ?? detectDelimiter(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 2;
      } else if (ch === '"') {
        inQuotes = false;
        i++;
      } else {
        field += ch;
        i++;
      }
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === delim) {
      row.push(field);
      field = '';
      i++;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      i++;
      continue;
    }
    field += ch;
    i++;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function detectDelimiter(text: string): string {
  const firstLine = text.slice(0, text.indexOf('\n') === -1 ? undefined : text.indexOf('\n'));
  const commas = (firstLine.match(/,/g) ?? []).length;
  const semis = (firstLine.match(/;/g) ?? []).length;
  const tabs = (firstLine.match(/\t/g) ?? []).length;
  if (tabs > commas && tabs > semis) return '\t';
  return semis > commas ? ';' : ',';
}

function escapeCsvField(value: string, delim: string): string {
  if (value.includes('"') || value.includes(delim) || value.includes('\n') || value.includes('\r')) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function toCsv(matrix: string[][], delim = ','): string {
  return matrix.map((row) => row.map((v) => escapeCsvField(v, delim)).join(delim)).join('\n');
}

/** Tab-separated text for the system clipboard (Excel/Numbers compatible). */
export function toTsv(matrix: string[][]): string {
  return matrix
    .map((row) => row.map((v) => v.replace(/\t/g, ' ').replace(/\r?\n/g, ' ')).join('\t'))
    .join('\n');
}

/** Parse clipboard text — TSV if it contains tabs, otherwise single column of lines. */
export function fromClipboardText(text: string): string[][] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  if (normalized.includes('\t')) {
    return normalized.split('\n').map((line) => line.split('\t'));
  }
  return normalized.split('\n').map((line) => [line]);
}

export function downloadFile(filename: string, content: string, mime = 'text/csv') {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
