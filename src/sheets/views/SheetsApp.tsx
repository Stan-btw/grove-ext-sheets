/**
 * Grove Sheets — main application component.
 *
 * Owns selection, editing and clipboard state; composes the toolbar,
 * formula bar, grid, sheet tabs and the live status bar.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Plus, X } from 'lucide-react';
import { ContextMenu, type ContextMenuEntry } from '@grove/ui';
import {
  CellStyle,
  CellValue,
  MAX_COLS,
  MAX_ROWS,
  NumberFormat,
  SelectionRange,
  cellKey,
  cellName,
  colName,
  normalizeRange,
} from '../model/types';
import { formatValue } from '../model/formula';
import { useWorkbook } from '../model/useWorkbook';
import { Grid, EditingState } from '../components/Grid';
import { Toolbar } from '../components/Toolbar';
import { downloadFile, fromClipboardText, parseCsv, toCsv, toTsv } from '../model/csv';

interface ContextMenuState {
  x: number;
  y: number;
  row: number;
  col: number;
}

export function SheetsApp() {
  const wb = useWorkbook();
  const [selection, setSelection] = useState<SelectionRange>({
    startRow: 0,
    startCol: 0,
    endRow: 0,
    endCol: 0,
  });
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [renamingSheet, setRenamingSheet] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const internalClip = useRef<{
    text: string;
    raw: string[][];
    styles: (CellStyle | undefined)[][];
    originRow: number;
    originCol: number;
    cut?: { sheetId: string; range: SelectionRange };
  } | null>(null);

  const { activeSheet, activeValues } = wb;
  const norm = normalizeRange(selection);
  const activeCellRaw = activeSheet.cells[cellKey(selection.startRow, selection.startCol)]?.raw ?? '';
  const activeStyle: CellStyle = useMemo(
    () => activeSheet.cells[cellKey(selection.startRow, selection.startCol)]?.style ?? {},
    [activeSheet.cells, selection.startRow, selection.startCol]
  );

  // Reset selection when switching sheets
  const prevSheetId = useRef(activeSheet.id);
  useEffect(() => {
    if (prevSheetId.current !== activeSheet.id) {
      prevSheetId.current = activeSheet.id;
      setSelection({ startRow: 0, startCol: 0, endRow: 0, endCol: 0 });
      setEditing(null);
    }
  }, [activeSheet.id]);

  // ── Used range (for ⌘A and CSV export) ──
  const usedRange = useMemo(() => {
    let maxRow = 0;
    let maxCol = 0;
    let any = false;
    for (const key of Object.keys(activeSheet.cells)) {
      const i = key.indexOf(',');
      const r = Number(key.slice(0, i));
      const c = Number(key.slice(i + 1));
      if (activeSheet.cells[key].raw === '' && !activeSheet.cells[key].style) continue;
      any = true;
      if (r > maxRow) maxRow = r;
      if (c > maxCol) maxCol = c;
    }
    return any ? { maxRow, maxCol } : null;
  }, [activeSheet.cells]);

  // ── Editing ──
  const startEdit = useCallback(
    (row: number, col: number, initial?: string) => {
      const raw = wb.activeSheet.cells[cellKey(row, col)]?.raw ?? '';
      setSelection({ startRow: row, startCol: col, endRow: row, endCol: col });
      setEditing(
        initial !== undefined
          ? { row, col, value: initial, mode: 'replace' }
          : { row, col, value: raw, mode: 'edit' }
      );
    },
    [wb.activeSheet]
  );

  const commitEdit = useCallback(
    (move: 'down' | 'right' | 'none') => {
      setEditing((ed) => {
        if (!ed) return null;
        wb.setCellRaw(ed.row, ed.col, ed.value);
        let { row, col } = ed;
        if (move === 'down') row = Math.min(MAX_ROWS - 1, row + 1);
        if (move === 'right') col = Math.min(MAX_COLS - 1, col + 1);
        setSelection({ startRow: row, startCol: col, endRow: row, endCol: col });
        return null;
      });
      containerRef.current?.focus();
    },
    [wb]
  );

  const cancelEdit = useCallback(() => {
    setEditing(null);
    containerRef.current?.focus();
  }, []);

  // ── Clipboard ──
  const collectSelection = useCallback(() => {
    const raw: string[][] = [];
    const styles: (CellStyle | undefined)[][] = [];
    const display: string[][] = [];
    for (let r = norm.startRow; r <= norm.endRow; r++) {
      const rawRow: string[] = [];
      const styleRow: (CellStyle | undefined)[] = [];
      const dispRow: string[] = [];
      for (let c = norm.startCol; c <= norm.endCol; c++) {
        const key = cellKey(r, c);
        const cell = activeSheet.cells[key];
        rawRow.push(cell?.raw ?? '');
        styleRow.push(cell?.style);
        dispRow.push(formatValue(activeValues?.get(key) ?? null, cell?.style));
      }
      raw.push(rawRow);
      styles.push(styleRow);
      display.push(dispRow);
    }
    return { raw, styles, display };
  }, [norm, activeSheet.cells, activeValues]);

  const doCopy = useCallback(
    (e: ClipboardEvent | React.ClipboardEvent, cut: boolean) => {
      if (editing) return; // let the input handle it
      const { raw, styles, display } = collectSelection();
      const text = toTsv(display);
      e.clipboardData?.setData('text/plain', text);
      e.preventDefault();
      internalClip.current = {
        text,
        raw,
        styles,
        originRow: norm.startRow,
        originCol: norm.startCol,
        cut: cut ? { sheetId: activeSheet.id, range: { ...norm } } : undefined,
      };
    },
    [editing, collectSelection, norm, activeSheet.id]
  );

  const doPaste = useCallback(
    (e: ClipboardEvent | React.ClipboardEvent) => {
      if (editing) return;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      e.preventDefault();
      const clip = internalClip.current;
      if (clip && clip.text === text) {
        // internal paste — keep formulas (shifted) and styles
        if (clip.cut) {
          const r = normalizeRange(clip.cut.range);
          if (clip.cut.sheetId === activeSheet.id) {
            wb.clearRange(r.startRow, r.startCol, r.endRow, r.endCol, true);
          }
          internalClip.current = { ...clip, cut: undefined };
          wb.setCells(norm.startRow, norm.startCol, clip.raw, clip.styles);
        } else {
          wb.setCells(norm.startRow, norm.startCol, clip.raw, clip.styles, {
            row: clip.originRow,
            col: clip.originCol,
          });
        }
      } else if (text) {
        wb.setCells(norm.startRow, norm.startCol, fromClipboardText(text));
      }
    },
    [editing, norm, wb, activeSheet.id]
  );

  useEffect(() => {
    const copy = (e: ClipboardEvent) => doCopy(e, false);
    const cut = (e: ClipboardEvent) => doCopy(e, true);
    const paste = (e: ClipboardEvent) => doPaste(e);
    document.addEventListener('copy', copy);
    document.addEventListener('cut', cut);
    document.addEventListener('paste', paste);
    return () => {
      document.removeEventListener('copy', copy);
      document.removeEventListener('cut', cut);
      document.removeEventListener('paste', paste);
    };
  }, [doCopy, doPaste]);

  // ── Fill down / right ──
  const fill = useCallback(
    (direction: 'down' | 'right') => {
      const matrix: string[][] = [];
      if (direction === 'down') {
        if (norm.endRow === norm.startRow) return;
        for (let r = norm.startRow; r <= norm.endRow; r++) {
          const row: string[] = [];
          for (let c = norm.startCol; c <= norm.endCol; c++) {
            const src = activeSheet.cells[cellKey(norm.startRow, c)]?.raw ?? '';
            row.push(src);
          }
          matrix.push(row);
        }
        // each row pastes the top row shifted relatively
        for (let r = norm.startRow + 1; r <= norm.endRow; r++) {
          wb.setCells(r, norm.startCol, [matrix[0]], undefined, {
            row: norm.startRow,
            col: norm.startCol,
          });
        }
      } else {
        if (norm.endCol === norm.startCol) return;
        const colVals: string[][] = [];
        for (let r = norm.startRow; r <= norm.endRow; r++) {
          colVals.push([activeSheet.cells[cellKey(r, norm.startCol)]?.raw ?? '']);
        }
        for (let c = norm.startCol + 1; c <= norm.endCol; c++) {
          wb.setCells(norm.startRow, c, colVals, undefined, {
            row: norm.startRow,
            col: norm.startCol,
          });
        }
      }
    },
    [norm, activeSheet.cells, wb]
  );

  // ── Keyboard ──
  const moveSelection = useCallback(
    (dRow: number, dCol: number, extend: boolean, jump: boolean) => {
      setSelection((sel) => {
        const base = extend
          ? { row: sel.endRow, col: sel.endCol }
          : { row: sel.startRow, col: sel.startCol };
        let row = base.row;
        let col = base.col;
        if (jump) {
          const limitRow = usedRange?.maxRow ?? 0;
          const limitCol = usedRange?.maxCol ?? 0;
          if (dRow < 0) row = 0;
          if (dRow > 0) row = Math.max(limitRow, 0);
          if (dCol < 0) col = 0;
          if (dCol > 0) col = Math.max(limitCol, 0);
        } else {
          row = Math.max(0, Math.min(MAX_ROWS - 1, row + dRow));
          col = Math.max(0, Math.min(MAX_COLS - 1, col + dCol));
        }
        return extend
          ? { ...sel, endRow: row, endCol: col }
          : { startRow: row, startCol: col, endRow: row, endCol: col };
      });
    },
    [usedRange]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (editing) return;
      const mod = e.metaKey || e.ctrlKey;

      const arrows: Record<string, [number, number]> = {
        ArrowUp: [-1, 0],
        ArrowDown: [1, 0],
        ArrowLeft: [0, -1],
        ArrowRight: [0, 1],
      };
      if (arrows[e.key]) {
        e.preventDefault();
        const [dr, dc] = arrows[e.key];
        moveSelection(dr, dc, e.shiftKey, mod);
        return;
      }

      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) wb.redo();
        else wb.undo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        wb.redo();
        return;
      }
      if (mod && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        if (usedRange) {
          setSelection({ startRow: 0, startCol: 0, endRow: usedRange.maxRow, endCol: usedRange.maxCol });
        }
        return;
      }
      if (mod && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        toggleStyle('bold');
        return;
      }
      if (mod && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        toggleStyle('italic');
        return;
      }
      if (mod && e.key.toLowerCase() === 'u') {
        e.preventDefault();
        toggleStyle('underline');
        return;
      }
      if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        fill('down');
        return;
      }
      if (mod && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        fill('right');
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        wb.clearRange(norm.startRow, norm.startCol, norm.endRow, norm.endCol);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        startEdit(selection.startRow, selection.startCol);
        return;
      }
      if (e.key === 'F2') {
        e.preventDefault();
        startEdit(selection.startRow, selection.startCol);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        moveSelection(0, e.shiftKey ? -1 : 1, false, false);
        return;
      }
      if (e.key === 'Escape') {
        internalClip.current = internalClip.current
          ? { ...internalClip.current, cut: undefined }
          : null;
        setMenu(null);
        return;
      }

      // printable character starts editing (replace mode)
      if (!mod && e.key.length === 1 && !e.altKey) {
        e.preventDefault();
        startEdit(selection.startRow, selection.startCol, e.key);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editing, moveSelection, wb, norm, selection, startEdit, usedRange, fill]
  );

  // ── Formatting actions ──
  const toggleStyle = useCallback(
    (key: 'bold' | 'italic' | 'underline' | 'strike') => {
      const newValue = !activeStyle[key];
      wb.applyStyle(norm.startRow, norm.startCol, norm.endRow, norm.endCol, {
        [key]: newValue || undefined,
      });
    },
    [activeStyle, norm, wb]
  );

  const setAlign = useCallback(
    (align: 'left' | 'center' | 'right') => {
      wb.applyStyle(norm.startRow, norm.startCol, norm.endRow, norm.endCol, {
        align: activeStyle.align === align ? undefined : align,
      });
    },
    [activeStyle.align, norm, wb]
  );

  const setColor = useCallback(
    (key: 'color' | 'bg', value: string | undefined) => {
      wb.applyStyle(norm.startRow, norm.startCol, norm.endRow, norm.endCol, { [key]: value });
    },
    [norm, wb]
  );

  const setFormat = useCallback(
    (format: NumberFormat) => {
      wb.applyStyle(norm.startRow, norm.startCol, norm.endRow, norm.endCol, {
        format: format === 'auto' ? undefined : format,
      });
    },
    [norm, wb]
  );

  const changeDecimals = useCallback(
    (delta: number) => {
      wb.applyStyle(norm.startRow, norm.startCol, norm.endRow, norm.endCol, (s) => ({
        decimals: Math.max(0, Math.min(10, (s.decimals ?? 2) + delta)),
        format: s.format ?? 'number',
      }));
    },
    [norm, wb]
  );

  const clearFormatting = useCallback(() => {
    wb.applyStyle(norm.startRow, norm.startCol, norm.endRow, norm.endCol, {
      bold: undefined,
      italic: undefined,
      underline: undefined,
      strike: undefined,
      align: undefined,
      color: undefined,
      bg: undefined,
      format: undefined,
      decimals: undefined,
    });
  }, [norm, wb]);

  // ── CSV ──
  const importCsv = useCallback(
    (file: File) => {
      const reader = new FileReader();
      reader.onload = () => {
        const matrix = parseCsv(String(reader.result ?? ''));
        wb.importSheetCells(matrix, file.name.replace(/\.[^.]+$/, ''));
      };
      reader.readAsText(file);
    },
    [wb]
  );

  const importLocalCsvPath = useCallback(
    async (filePath: string) => {
      const trimmed = filePath.trim();
      if (!trimmed || !window.grove?.files?.preview) return;
      try {
        const preview = await window.grove.files.preview(trimmed);
        if (preview.kind === 'text' && preview.text) {
          const filename = trimmed.split(/[\\/]/).filter(Boolean).pop() ?? 'Import';
          const matrix = parseCsv(preview.text);
          wb.importSheetCells(matrix, filename.replace(/\.[^.]+$/, '') || 'Import');
        }
      } catch (err) {
        console.debug('[sheets] failed to import local csv path', trimmed, err);
      }
    },
    [wb]
  );

  const initialCsvImportedRef = useRef(false);
  useEffect(() => {
    if (initialCsvImportedRef.current || typeof window === 'undefined') return;
    const importPath = new URLSearchParams(window.location.search).get('importPath');
    if (!importPath) return;
    initialCsvImportedRef.current = true;
    void importLocalCsvPath(importPath);
  }, [importLocalCsvPath]);

  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    listen<{ path?: string }>('grove://sheets-import-file', ({ payload }) => {
      if (!active || !payload?.path) return;
      void importLocalCsvPath(payload.path);
    })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [importLocalCsvPath]);

  const exportCsv = useCallback(() => {
    if (!usedRange) return;
    const matrix: string[][] = [];
    for (let r = 0; r <= usedRange.maxRow; r++) {
      const row: string[] = [];
      for (let c = 0; c <= usedRange.maxCol; c++) {
        const key = cellKey(r, c);
        const cell = activeSheet.cells[key];
        row.push(formatValue(activeValues?.get(key) ?? null, cell?.style));
      }
      matrix.push(row);
    }
    downloadFile(`${activeSheet.name}.csv`, toCsv(matrix));
  }, [usedRange, activeSheet, activeValues]);

  // ── Selection stats ──
  const stats = useMemo(() => {
    let count = 0;
    let numeric = 0;
    let sum = 0;
    const limit = 100000;
    let scanned = 0;
    outer: for (let r = norm.startRow; r <= norm.endRow; r++) {
      for (let c = norm.startCol; c <= norm.endCol; c++) {
        if (++scanned > limit) break outer;
        const v = activeValues?.get(cellKey(r, c));
        if (v === undefined || v === null || v === '') continue;
        count++;
        if (typeof v === 'number') {
          numeric++;
          sum += v;
        }
      }
    }
    return { count, numeric, sum, avg: numeric ? sum / numeric : null };
  }, [norm, activeValues]);

  // ── Context menu ──
  const handleContextMenu = useCallback((e: React.MouseEvent, row: number, col: number) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, row, col });
  }, []);

  const menuEntries = useMemo<ContextMenuEntry[]>(() => {
    if (!menu) return [];
    const rows = norm.endRow - norm.startRow + 1;
    const cols = norm.endCol - norm.startCol + 1;
    const rowLabel = rows > 1 ? `${rows} rows` : 'row';
    const colLabel = cols > 1 ? `${cols} columns` : 'column';
    return [
      {
        type: 'item',
        label: `Insert ${rowLabel} above`,
        sfSymbol: 'arrow.up.to.line',
        onSelect: () => wb.insertRows(norm.startRow, rows),
      },
      {
        type: 'item',
        label: `Insert ${rowLabel} below`,
        sfSymbol: 'arrow.down.to.line',
        onSelect: () => wb.insertRows(norm.endRow + 1, rows),
      },
      {
        type: 'item',
        label: `Delete ${rowLabel}`,
        sfSymbol: 'trash',
        danger: true,
        onSelect: () => wb.insertRows(norm.startRow, -rows),
      },
      { type: 'separator' },
      {
        type: 'item',
        label: `Insert ${colLabel} left`,
        sfSymbol: 'arrow.left.to.line',
        onSelect: () => wb.insertCols(norm.startCol, cols),
      },
      {
        type: 'item',
        label: `Insert ${colLabel} right`,
        sfSymbol: 'arrow.right.to.line',
        onSelect: () => wb.insertCols(norm.endCol + 1, cols),
      },
      {
        type: 'item',
        label: `Delete ${colLabel}`,
        sfSymbol: 'trash',
        danger: true,
        onSelect: () => wb.insertCols(norm.startCol, -cols),
      },
      { type: 'separator' },
      {
        type: 'item',
        label: 'Clear contents',
        sfSymbol: 'eraser',
        onSelect: () => wb.clearRange(norm.startRow, norm.startCol, norm.endRow, norm.endCol),
      },
      {
        type: 'item',
        label: 'Clear all (incl. formatting)',
        sfSymbol: 'trash',
        danger: true,
        onSelect: () => wb.clearRange(norm.startRow, norm.startCol, norm.endRow, norm.endCol, true),
      },
    ];
  }, [menu, norm, wb]);

  // ── Formula bar ──
  const formulaBarValue = editing ? editing.value : activeCellRaw;
  const selectionLabel =
    norm.startRow === norm.endRow && norm.startCol === norm.endCol
      ? cellName(selection.startRow, selection.startCol)
      : `${cellName(norm.startRow, norm.startCol)}:${cellName(norm.endRow, norm.endCol)}`;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <Toolbar
        activeStyle={activeStyle}
        canUndo={wb.canUndo}
        canRedo={wb.canRedo}
        onUndo={wb.undo}
        onRedo={wb.redo}
        onToggle={toggleStyle}
        onAlign={setAlign}
        onColor={setColor}
        onFormat={setFormat}
        onDecimals={changeDecimals}
        onClearFormatting={clearFormatting}
        onImportCsv={importCsv}
        onExportCsv={exportCsv}
      />

      {/* Formula bar */}
      <div className="flex h-8 flex-shrink-0 items-center gap-2 border-b border-border bg-card px-2">
        <div className="flex h-6 w-24 flex-shrink-0 items-center justify-center rounded border border-border bg-background font-mono text-[11px] text-muted-foreground">
          {selectionLabel}
        </div>
        <span className="select-none font-mono text-[11px] italic text-muted-foreground">fx</span>
        <input
          className="h-6 min-w-0 flex-1 rounded border border-transparent bg-transparent px-1.5 font-mono text-[12px] outline-none focus:border-border focus:bg-background"
          value={formulaBarValue}
          spellCheck={false}
          onFocus={() => {
            if (!editing) {
              setEditing({
                row: selection.startRow,
                col: selection.startCol,
                value: activeCellRaw,
                mode: 'edit',
              });
            }
          }}
          onChange={(e) => {
            const value = e.target.value;
            setEditing((ed) =>
              ed
                ? { ...ed, value }
                : { row: selection.startRow, col: selection.startCol, value, mode: 'edit' }
            );
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitEdit('down');
            } else if (e.key === 'Escape') {
              e.preventDefault();
              cancelEdit();
            }
          }}
        />
      </div>

      {/* Grid */}
      <div
        ref={containerRef}
        tabIndex={0}
        className="flex min-h-0 flex-1 flex-col outline-none"
        onKeyDown={handleKeyDown}
      >
        <Grid
          sheet={activeSheet}
          values={activeValues}
          selection={selection}
          onSelect={(r) => {
            if (editing) commitEdit('none');
            setSelection(r);
          }}
          editing={editing}
          onEditingChange={(value) => setEditing((ed) => (ed ? { ...ed, value } : ed))}
          onStartEdit={startEdit}
          onCommit={commitEdit}
          onCancel={cancelEdit}
          onResizeCol={wb.setColWidth}
          onContextMenu={handleContextMenu}
        />
      </div>

      {/* Sheet tabs + status bar */}
      <div className="flex h-8 flex-shrink-0 items-center border-t border-border bg-card px-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {wb.workbook.sheets.map((sheet) => {
            const active = sheet.id === activeSheet.id;
            return (
              <div
                key={sheet.id}
                className={`group flex h-6 flex-shrink-0 items-center gap-1 rounded-md px-2.5 text-[11px] transition-colors ${
                  active
                    ? 'bg-primary/15 font-medium text-primary-text'
                    : 'cursor-pointer text-muted-foreground hover:bg-accent hover:text-foreground'
                }`}
                onClick={() => wb.setActiveSheet(sheet.id)}
                onDoubleClick={() => setRenamingSheet(sheet.id)}
              >
                {renamingSheet === sheet.id ? (
                  <input
                    autoFocus
                    defaultValue={sheet.name}
                    className="w-20 bg-transparent text-[11px] outline-none"
                    onBlur={(e) => {
                      wb.renameSheet(sheet.id, e.target.value);
                      setRenamingSheet(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                      if (e.key === 'Escape') setRenamingSheet(null);
                      e.stopPropagation();
                    }}
                  />
                ) : (
                  <span className="select-none whitespace-nowrap">{sheet.name}</span>
                )}
                {wb.workbook.sheets.length > 1 && (
                  <button
                    type="button"
                    title="Delete sheet"
                    className="hidden rounded p-0.5 text-muted-foreground hover:text-destructive group-hover:block"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (window.confirm(`Delete sheet "${sheet.name}"?`)) wb.deleteSheet(sheet.id);
                    }}
                  >
                    <X size={10} />
                  </button>
                )}
              </div>
            );
          })}
          <button
            type="button"
            title="Add sheet"
            className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={wb.addSheet}
          >
            <Plus size={13} />
          </button>
        </div>

        <div className="flex flex-shrink-0 items-center gap-3 px-2 font-mono text-[10px] text-muted-foreground">
          {stats.numeric > 0 && (
            <>
              <span>
                Sum <span className="text-foreground">{formatValue(stats.sum)}</span>
              </span>
              <span>
                Avg <span className="text-foreground">{stats.avg !== null ? formatValue(stats.avg) : '—'}</span>
              </span>
            </>
          )}
          {stats.count > 1 && <span>Count {stats.count}</span>}
          <span>
            {colName(MAX_COLS - 1)}{MAX_ROWS} grid
          </span>
        </div>
      </div>

      {/* Context menu */}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          entries={menuEntries}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}

/** Re-export for tests */
export type { CellValue };
