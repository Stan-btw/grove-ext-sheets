/**
 * Grove Sheets — core data model.
 *
 * Cells are stored sparsely: a sheet maps "row,col" keys to Cell objects.
 * Raw user input lives in `raw`; computed values are derived on demand by
 * the formula engine and never persisted.
 */

export const MAX_ROWS = 1000;
export const MAX_COLS = 104; // A..CZ
export const DEFAULT_COL_WIDTH = 96;
export const DEFAULT_ROW_HEIGHT = 26;

export type HorizontalAlign = 'left' | 'center' | 'right';

export type NumberFormat = 'auto' | 'number' | 'currency' | 'percent';

export interface CellStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  align?: HorizontalAlign;
  color?: string;
  bg?: string;
  format?: NumberFormat;
  /** decimal places for number/currency/percent formats */
  decimals?: number;
}

export interface Cell {
  /** Raw user input — formulas start with '=' */
  raw: string;
  style?: CellStyle;
}

/** "row,col" — both zero-based */
export type CellKey = string;

export interface SheetData {
  id: string;
  name: string;
  cells: Record<CellKey, Cell>;
  colWidths: Record<number, number>;
  rowHeights: Record<number, number>;
}

export interface Workbook {
  version: 1;
  sheets: SheetData[];
  activeSheetId: string;
}

export type CellValue = number | string | boolean | null | FormulaError;

export class FormulaError {
  constructor(public code: string, public detail?: string) {}
  toString() {
    return this.code;
  }
}

export const ERR = {
  DIV0: () => new FormulaError('#DIV/0!'),
  VALUE: (d?: string) => new FormulaError('#VALUE!', d),
  REF: (d?: string) => new FormulaError('#REF!', d),
  NAME: (d?: string) => new FormulaError('#NAME?', d),
  CYCLE: () => new FormulaError('#CYCLE!'),
  NA: (d?: string) => new FormulaError('#N/A', d),
  NUM: (d?: string) => new FormulaError('#NUM!', d),
};

export function cellKey(row: number, col: number): CellKey {
  return `${row},${col}`;
}

export function parseKey(key: CellKey): { row: number; col: number } {
  const i = key.indexOf(',');
  return { row: Number(key.slice(0, i)), col: Number(key.slice(i + 1)) };
}

/** 0 -> A, 25 -> Z, 26 -> AA … */
export function colName(col: number): string {
  let name = '';
  let n = col;
  while (n >= 0) {
    name = String.fromCharCode(65 + (n % 26)) + name;
    n = Math.floor(n / 26) - 1;
  }
  return name;
}

/** A -> 0, Z -> 25, AA -> 26 … */
export function colIndex(name: string): number {
  let n = 0;
  for (let i = 0; i < name.length; i++) {
    n = n * 26 + (name.charCodeAt(i) - 64);
  }
  return n - 1;
}

export function cellName(row: number, col: number): string {
  return `${colName(col)}${row + 1}`;
}

export interface SelectionRange {
  startRow: number;
  startCol: number;
  endRow: number;
  endCol: number;
}

export function normalizeRange(r: SelectionRange): SelectionRange {
  return {
    startRow: Math.min(r.startRow, r.endRow),
    startCol: Math.min(r.startCol, r.endCol),
    endRow: Math.max(r.startRow, r.endRow),
    endCol: Math.max(r.startCol, r.endCol),
  };
}
