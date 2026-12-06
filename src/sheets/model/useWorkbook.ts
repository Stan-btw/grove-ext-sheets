/**
 * Grove Sheets — workbook state management.
 *
 * Single source of truth for the workbook, with undo/redo (snapshot-based),
 * debounced localStorage persistence, and structural operations that keep
 * formula references consistent.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Cell,
  CellStyle,
  MAX_COLS,
  MAX_ROWS,
  SheetData,
  Workbook,
  cellKey,
  parseKey,
} from './types';
import {
  adjustForColChange,
  adjustForRowChange,
  evaluateWorkbook,
  shiftFormula,
} from './formula';

const STORAGE_KEY = 'grove.sheets.workbook';
const HISTORY_LIMIT = 100;

function makeSheetId() {
  return `sheet-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function emptySheet(name: string): SheetData {
  return { id: makeSheetId(), name, cells: {}, colWidths: {}, rowHeights: {} };
}

function defaultWorkbook(): Workbook {
  const sheet = emptySheet('Sheet1');
  return { version: 1, sheets: [sheet], activeSheetId: sheet.id };
}

function loadWorkbook(): Workbook {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultWorkbook();
    const parsed = JSON.parse(raw) as Workbook;
    if (!parsed.sheets?.length) return defaultWorkbook();
    if (!parsed.sheets.some((s) => s.id === parsed.activeSheetId)) {
      parsed.activeSheetId = parsed.sheets[0].id;
    }
    return parsed;
  } catch {
    return defaultWorkbook();
  }
}

/** Apply a formula-rewriting function to every formula cell of a sheet. */
function rewriteSheetFormulas(sheet: SheetData, rewrite: (f: string) => string): SheetData {
  const cells: Record<string, Cell> = {};
  for (const [key, cell] of Object.entries(sheet.cells)) {
    cells[key] = cell.raw.startsWith('=')
      ? { ...cell, raw: '=' + rewrite(cell.raw.slice(1)) }
      : cell;
  }
  return { ...sheet, cells };
}

function remapIndexes<T>(map: Record<number, T>, index: number, count: number): Record<number, T> {
  const out: Record<number, T> = {};
  for (const [k, v] of Object.entries(map)) {
    const i = Number(k);
    if (count > 0) {
      out[i >= index ? i + count : i] = v;
    } else {
      const removed = -count;
      if (i >= index && i < index + removed) continue;
      out[i >= index + removed ? i - removed : i] = v;
    }
  }
  return out;
}

export interface ClipboardPayload {
  /** rectangular matrix of raw cell inputs ('' = empty) */
  raw: string[][];
  styles: (CellStyle | undefined)[][];
  /** origin of the copy, used to shift relative references on paste */
  originRow: number;
  originCol: number;
  cut?: { sheetId: string; startRow: number; startCol: number };
}

export function useWorkbook() {
  const [workbook, setWorkbook] = useState<Workbook>(loadWorkbook);
  const undoStack = useRef<Workbook[]>([]);
  const redoStack = useRef<Workbook[]>([]);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Persistence (debounced) ──
  useEffect(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(workbook));
      } catch (err) {
        console.warn('Sheets: failed to persist workbook', err);
      }
    }, 400);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [workbook]);

  // ── Derived: computed values ──
  const evaluated = useMemo(() => evaluateWorkbook(workbook), [workbook]);

  const activeSheet = useMemo(
    () => workbook.sheets.find((s) => s.id === workbook.activeSheetId) ?? workbook.sheets[0],
    [workbook]
  );

  const activeValues = evaluated.values.get(activeSheet.id);

  // ── Mutation core ──
  /** Apply a mutation, recording history (pass recordHistory=false for view-only changes). */
  const mutate = useCallback(
    (fn: (wb: Workbook) => Workbook, recordHistory = true) => {
      setWorkbook((prev) => {
        const next = fn(prev);
        if (next === prev) return prev;
        if (recordHistory) {
          undoStack.current.push(prev);
          if (undoStack.current.length > HISTORY_LIMIT) undoStack.current.shift();
          redoStack.current = [];
        }
        return next;
      });
    },
    []
  );

  const undo = useCallback(() => {
    setWorkbook((prev) => {
      const last = undoStack.current.pop();
      if (!last) return prev;
      redoStack.current.push(prev);
      return last;
    });
  }, []);

  const redo = useCallback(() => {
    setWorkbook((prev) => {
      const next = redoStack.current.pop();
      if (!next) return prev;
      undoStack.current.push(prev);
      return next;
    });
  }, []);

  // ── Helpers operating on the active sheet ──
  const updateActiveSheet = useCallback(
    (fn: (sheet: SheetData) => SheetData, recordHistory = true) => {
      mutate(
        (wb) => ({
          ...wb,
          sheets: wb.sheets.map((s) => (s.id === wb.activeSheetId ? fn(s) : s)),
        }),
        recordHistory
      );
    },
    [mutate]
  );

  const setCellRaw = useCallback(
    (row: number, col: number, raw: string) => {
      updateActiveSheet((sheet) => {
        const key = cellKey(row, col);
        const existing = sheet.cells[key];
        if ((existing?.raw ?? '') === raw) return sheet;
        const cells = { ...sheet.cells };
        if (raw === '' && !existing?.style) {
          delete cells[key];
        } else {
          cells[key] = { raw, style: existing?.style };
        }
        return { ...sheet, cells };
      });
    },
    [updateActiveSheet]
  );

  /** Bulk set raw values from a matrix anchored at (row, col). */
  const setCells = useCallback(
    (
      row: number,
      col: number,
      matrix: string[][],
      styles?: (CellStyle | undefined)[][],
      shiftFrom?: { row: number; col: number }
    ) => {
      updateActiveSheet((sheet) => {
        const cells = { ...sheet.cells };
        for (let r = 0; r < matrix.length; r++) {
          for (let c = 0; c < (matrix[r]?.length ?? 0); c++) {
            const tr = row + r;
            const tc = col + c;
            if (tr >= MAX_ROWS || tc >= MAX_COLS) continue;
            let raw = matrix[r][c] ?? '';
            if (shiftFrom && raw.startsWith('=')) {
              raw = '=' + shiftFormula(raw.slice(1), row - shiftFrom.row, col - shiftFrom.col);
            }
            const key = cellKey(tr, tc);
            const style = styles?.[r]?.[c] ?? cells[key]?.style;
            if (raw === '' && !style) delete cells[key];
            else cells[key] = { raw, style };
          }
        }
        return { ...sheet, cells };
      });
    },
    [updateActiveSheet]
  );

  const clearRange = useCallback(
    (startRow: number, startCol: number, endRow: number, endCol: number, includeStyle = false) => {
      updateActiveSheet((sheet) => {
        const cells = { ...sheet.cells };
        let changed = false;
        for (let r = startRow; r <= endRow; r++) {
          for (let c = startCol; c <= endCol; c++) {
            const key = cellKey(r, c);
            const cell = cells[key];
            if (!cell) continue;
            changed = true;
            if (includeStyle || !cell.style) delete cells[key];
            else cells[key] = { raw: '', style: cell.style };
          }
        }
        return changed ? { ...sheet, cells } : sheet;
      });
    },
    [updateActiveSheet]
  );

  const applyStyle = useCallback(
    (
      startRow: number,
      startCol: number,
      endRow: number,
      endCol: number,
      patch: Partial<CellStyle> | ((s: CellStyle) => Partial<CellStyle>)
    ) => {
      updateActiveSheet((sheet) => {
        const cells = { ...sheet.cells };
        for (let r = startRow; r <= endRow; r++) {
          for (let c = startCol; c <= endCol; c++) {
            const key = cellKey(r, c);
            const cell = cells[key] ?? { raw: '' };
            const current = cell.style ?? {};
            const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) };
            // drop undefined entries so styles stay sparse
            for (const k of Object.keys(next) as (keyof CellStyle)[]) {
              if (next[k] === undefined) delete next[k];
            }
            const hasStyle = Object.keys(next).length > 0;
            if (!hasStyle && cell.raw === '') delete cells[key];
            else cells[key] = { raw: cell.raw, style: hasStyle ? next : undefined };
          }
        }
        return { ...sheet, cells };
      });
    },
    [updateActiveSheet]
  );

  // ── Structural ops ──
  const insertRows = useCallback(
    (index: number, count: number) => {
      mutate((wb) => ({
        ...wb,
        sheets: wb.sheets.map((sheet) => {
          let next = sheet;
          if (sheet.id === wb.activeSheetId) {
            const cells: Record<string, Cell> = {};
            for (const [key, cell] of Object.entries(sheet.cells)) {
              const { row, col } = parseKey(key);
              if (count > 0) {
                cells[cellKey(row >= index ? row + count : row, col)] = cell;
              } else {
                const removed = -count;
                if (row >= index && row < index + removed) continue;
                cells[cellKey(row >= index + removed ? row - removed : row, col)] = cell;
              }
            }
            next = {
              ...sheet,
              cells,
              rowHeights: remapIndexes(sheet.rowHeights, index, count),
            };
          }
          // all sheets may reference the active sheet — but only same-sheet refs
          // are rewritten (cross-sheet refs keep coordinates by design)
          return sheet.id === wb.activeSheetId
            ? rewriteSheetFormulas(next, (f) => adjustForRowChange(f, index, count))
            : next;
        }),
      }));
    },
    [mutate]
  );

  const insertCols = useCallback(
    (index: number, count: number) => {
      mutate((wb) => ({
        ...wb,
        sheets: wb.sheets.map((sheet) => {
          if (sheet.id !== wb.activeSheetId) return sheet;
          const cells: Record<string, Cell> = {};
          for (const [key, cell] of Object.entries(sheet.cells)) {
            const { row, col } = parseKey(key);
            if (count > 0) {
              cells[cellKey(row, col >= index ? col + count : col)] = cell;
            } else {
              const removed = -count;
              if (col >= index && col < index + removed) continue;
              cells[cellKey(row, col >= index + removed ? col - removed : col)] = cell;
            }
          }
          const next = {
            ...sheet,
            cells,
            colWidths: remapIndexes(sheet.colWidths, index, count),
          };
          return rewriteSheetFormulas(next, (f) => adjustForColChange(f, index, count));
        }),
      }));
    },
    [mutate]
  );

  const setColWidth = useCallback(
    (col: number, width: number) => {
      updateActiveSheet(
        (sheet) => ({
          ...sheet,
          colWidths: { ...sheet.colWidths, [col]: Math.max(32, Math.min(600, width)) },
        }),
        false
      );
    },
    [updateActiveSheet]
  );

  // ── Sheet management ──
  const addSheet = useCallback(() => {
    mutate((wb) => {
      let n = wb.sheets.length + 1;
      let name = `Sheet${n}`;
      while (wb.sheets.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
        n++;
        name = `Sheet${n}`;
      }
      const sheet = emptySheet(name);
      return { ...wb, sheets: [...wb.sheets, sheet], activeSheetId: sheet.id };
    });
  }, [mutate]);

  const renameSheet = useCallback(
    (id: string, name: string) => {
      const clean = name.trim().slice(0, 48);
      if (!clean) return;
      mutate((wb) => {
        if (wb.sheets.some((s) => s.id !== id && s.name.toLowerCase() === clean.toLowerCase())) {
          return wb;
        }
        return {
          ...wb,
          sheets: wb.sheets.map((s) => (s.id === id ? { ...s, name: clean } : s)),
        };
      });
    },
    [mutate]
  );

  const deleteSheet = useCallback(
    (id: string) => {
      mutate((wb) => {
        if (wb.sheets.length <= 1) return wb;
        const sheets = wb.sheets.filter((s) => s.id !== id);
        return {
          ...wb,
          sheets,
          activeSheetId: wb.activeSheetId === id ? sheets[0].id : wb.activeSheetId,
        };
      });
    },
    [mutate]
  );

  const setActiveSheet = useCallback(
    (id: string) => {
      mutate((wb) => (wb.activeSheetId === id ? wb : { ...wb, activeSheetId: id }), false);
    },
    [mutate]
  );

  const resetWorkbook = useCallback(() => {
    mutate(() => defaultWorkbook());
  }, [mutate]);

  const importSheetCells = useCallback(
    (matrix: string[][], name?: string) => {
      mutate((wb) => {
        const cells: Record<string, Cell> = {};
        for (let r = 0; r < Math.min(matrix.length, MAX_ROWS); r++) {
          for (let c = 0; c < Math.min(matrix[r]?.length ?? 0, MAX_COLS); c++) {
            const raw = matrix[r][c];
            if (raw !== '' && raw != null) cells[cellKey(r, c)] = { raw };
          }
        }
        const base = (name ?? 'Imported').replace(/[!'[\]]/g, '').trim() || 'Imported';
        let candidate = base;
        let n = 2;
        while (wb.sheets.some((s) => s.name.toLowerCase() === candidate.toLowerCase())) {
          candidate = `${base} ${n++}`;
        }
        const sheet: SheetData = { ...emptySheet(candidate), cells };
        return { ...wb, sheets: [...wb.sheets, sheet], activeSheetId: sheet.id };
      });
    },
    [mutate]
  );

  return {
    workbook,
    activeSheet,
    activeValues,
    evaluated,
    canUndo: undoStack.current.length > 0,
    canRedo: redoStack.current.length > 0,
    undo,
    redo,
    setCellRaw,
    setCells,
    clearRange,
    applyStyle,
    insertRows,
    insertCols,
    setColWidth,
    addSheet,
    renameSheet,
    deleteSheet,
    setActiveSheet,
    resetWorkbook,
    importSheetCells,
  };
}

export type WorkbookApi = ReturnType<typeof useWorkbook>;
