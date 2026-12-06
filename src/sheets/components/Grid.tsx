/**
 * Grove Sheets — virtualized grid.
 *
 * Renders only the visible window of a MAX_ROWS × MAX_COLS sheet inside a
 * scroll container. Headers are drawn in separate layers kept in sync with
 * the scroll offsets. Selection, cell editor and column resizing live here;
 * higher-level state (what is selected / edited) is owned by SheetsApp.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CellKey,
  CellValue,
  DEFAULT_COL_WIDTH,
  DEFAULT_ROW_HEIGHT,
  FormulaError,
  MAX_COLS,
  MAX_ROWS,
  SelectionRange,
  SheetData,
  cellKey,
  colName,
  normalizeRange,
} from '../model/types';
import { FUNCTION_DOCS, formatValue } from '../model/formula';

const HEADER_HEIGHT = 26;
const ROW_HEADER_WIDTH = 46;
const OVERSCAN = 4;

export interface EditingState {
  row: number;
  col: number;
  value: string;
  /** 'replace' = typing started fresh; 'edit' = F2/double-click on existing content */
  mode: 'replace' | 'edit';
}

interface GridProps {
  sheet: SheetData;
  values: Map<CellKey, CellValue> | undefined;
  selection: SelectionRange;
  onSelect: (range: SelectionRange) => void;
  editing: EditingState | null;
  onEditingChange: (value: string) => void;
  onStartEdit: (row: number, col: number, initial?: string) => void;
  onCommit: (move: 'down' | 'right' | 'none') => void;
  onCancel: () => void;
  onResizeCol: (col: number, width: number) => void;
  onContextMenu: (e: React.MouseEvent, row: number, col: number) => void;
}

function colWidth(sheet: SheetData, col: number): number {
  return sheet.colWidths[col] ?? DEFAULT_COL_WIDTH;
}

export function Grid({
  sheet,
  values,
  selection,
  onSelect,
  editing,
  onEditingChange,
  onStartEdit,
  onCommit,
  onCancel,
  onResizeCol,
  onContextMenu,
}: GridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLInputElement>(null);
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const [viewport, setViewport] = useState({ width: 800, height: 500 });
  const dragRef = useRef<{ kind: 'cells' | 'cols' | 'rows'; anchorRow: number; anchorCol: number } | null>(null);
  const resizeRef = useRef<{ col: number; startX: number; startWidth: number } | null>(null);
  const [autoIdx, setAutoIdx] = useState(0);

  // ── Column offsets (prefix sums) ──
  const colOffsets = useMemo(() => {
    const offsets = new Float64Array(MAX_COLS + 1);
    for (let c = 0; c < MAX_COLS; c++) offsets[c + 1] = offsets[c] + colWidth(sheet, c);
    return offsets;
  }, [sheet.colWidths]); // eslint-disable-line react-hooks/exhaustive-deps

  const totalWidth = colOffsets[MAX_COLS];
  const totalHeight = MAX_ROWS * DEFAULT_ROW_HEIGHT;

  // ── Viewport tracking ──
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setViewport({ width: el.clientWidth, height: el.clientHeight });
    });
    ro.observe(el);
    setViewport({ width: el.clientWidth, height: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setScroll({ top: el.scrollTop, left: el.scrollLeft });
  }, []);

  // ── Visible window ──
  const firstRow = Math.max(0, Math.floor(scroll.top / DEFAULT_ROW_HEIGHT) - OVERSCAN);
  const lastRow = Math.min(
    MAX_ROWS - 1,
    Math.ceil((scroll.top + viewport.height) / DEFAULT_ROW_HEIGHT) + OVERSCAN
  );

  const findCol = useCallback(
    (x: number) => {
      // binary search over prefix sums
      let lo = 0;
      let hi = MAX_COLS - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (colOffsets[mid + 1] <= x) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    },
    [colOffsets]
  );

  const firstCol = Math.max(0, findCol(scroll.left) - OVERSCAN);
  const lastCol = Math.min(MAX_COLS - 1, findCol(scroll.left + viewport.width) + OVERSCAN);

  // ── Ensure active cell is visible when selection moves ──
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const top = selection.endRow * DEFAULT_ROW_HEIGHT;
    const bottom = top + DEFAULT_ROW_HEIGHT;
    const left = colOffsets[selection.endCol];
    const right = colOffsets[selection.endCol + 1];
    if (top < el.scrollTop) el.scrollTop = top;
    else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
    if (left < el.scrollLeft) el.scrollLeft = left;
    else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth;
  }, [selection.endRow, selection.endCol, colOffsets]);

  // ── Mouse selection ──
  const cellFromEvent = useCallback(
    (e: React.MouseEvent | MouseEvent): { row: number; col: number } | null => {
      const el = scrollRef.current;
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left + el.scrollLeft;
      const y = e.clientY - rect.top + el.scrollTop;
      if (x < 0 || y < 0) return null;
      const row = Math.min(MAX_ROWS - 1, Math.floor(y / DEFAULT_ROW_HEIGHT));
      const col = Math.min(MAX_COLS - 1, findCol(x));
      return { row, col };
    },
    [findCol]
  );

  useEffect(() => {
    function onMove(e: MouseEvent) {
      if (resizeRef.current) {
        const { col, startX, startWidth } = resizeRef.current;
        onResizeCol(col, startWidth + (e.clientX - startX));
        return;
      }
      const drag = dragRef.current;
      if (!drag) return;
      const cell = cellFromEvent(e);
      if (!cell) return;
      if (drag.kind === 'cells') {
        onSelect({ startRow: drag.anchorRow, startCol: drag.anchorCol, endRow: cell.row, endCol: cell.col });
      } else if (drag.kind === 'cols') {
        onSelect({ startRow: 0, startCol: drag.anchorCol, endRow: MAX_ROWS - 1, endCol: cell.col });
      } else {
        onSelect({ startRow: drag.anchorRow, startCol: 0, endRow: cell.row, endCol: MAX_COLS - 1 });
      }
    }
    function onUp() {
      dragRef.current = null;
      resizeRef.current = null;
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [cellFromEvent, onSelect, onResizeCol]);

  const handleCellMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (e.button === 2) {
        const cell = cellFromEvent(e);
        if (cell) {
          const norm = normalizeRange(selection);
          const inside =
            cell.row >= norm.startRow && cell.row <= norm.endRow &&
            cell.col >= norm.startCol && cell.col <= norm.endCol;
          if (!inside) onSelect({ startRow: cell.row, startCol: cell.col, endRow: cell.row, endCol: cell.col });
        }
        return;
      }
      const cell = cellFromEvent(e);
      if (!cell) return;
      if (e.shiftKey) {
        onSelect({ ...selection, endRow: cell.row, endCol: cell.col });
      } else {
        onSelect({ startRow: cell.row, startCol: cell.col, endRow: cell.row, endCol: cell.col });
        dragRef.current = { kind: 'cells', anchorRow: cell.row, anchorCol: cell.col };
      }
    },
    [cellFromEvent, onSelect, selection]
  );

  const handleCellDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      const cell = cellFromEvent(e);
      if (cell) onStartEdit(cell.row, cell.col);
    },
    [cellFromEvent, onStartEdit]
  );

  // ── Editor focus ──
  useEffect(() => {
    if (editing) {
      setAutoIdx(0);
      const input = editorRef.current;
      if (input) {
        input.focus();
        if (editing.mode === 'edit') {
          input.setSelectionRange(input.value.length, input.value.length);
        }
      }
    }
  }, [editing?.row, editing?.col]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Formula autocomplete ──
  const autocomplete = useMemo(() => {
    if (!editing || !editing.value.startsWith('=')) return [];
    const m = /([A-Za-z][A-Za-z0-9.]*)$/.exec(editing.value);
    if (!m || m[1].length < 1) return [];
    const prefix = m[1].toUpperCase();
    return Object.keys(FUNCTION_DOCS)
      .filter((f) => f.startsWith(prefix) && f !== prefix)
      .slice(0, 8);
  }, [editing]);

  const acceptAutocomplete = useCallback(
    (name: string) => {
      if (!editing) return;
      const next = editing.value.replace(/([A-Za-z][A-Za-z0-9.]*)$/, `${name}(`);
      onEditingChange(next);
      editorRef.current?.focus();
    },
    [editing, onEditingChange]
  );

  const handleEditorKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (autocomplete.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setAutoIdx((i) => (i + 1) % autocomplete.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setAutoIdx((i) => (i - 1 + autocomplete.length) % autocomplete.length);
          return;
        }
        if (e.key === 'Tab') {
          e.preventDefault();
          acceptAutocomplete(autocomplete[autoIdx] ?? autocomplete[0]);
          return;
        }
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        onCommit(e.shiftKey ? 'none' : 'down');
      } else if (e.key === 'Tab') {
        e.preventDefault();
        onCommit('right');
      } else if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      } else if (
        (e.key === 'ArrowDown' || e.key === 'ArrowUp') &&
        editing?.mode === 'replace' &&
        !editing.value.startsWith('=')
      ) {
        // quick-entry mode: arrows commit and move like Excel
        e.preventDefault();
        onCommit('down');
      }
      e.stopPropagation();
    },
    [autocomplete, autoIdx, acceptAutocomplete, onCommit, onCancel, editing]
  );

  // ── Rendering ──
  const norm = normalizeRange(selection);

  const rows: React.ReactNode[] = [];
  for (let r = firstRow; r <= lastRow; r++) {
    const cellsOut: React.ReactNode[] = [];
    for (let c = firstCol; c <= lastCol; c++) {
      const key = cellKey(r, c);
      const cell = sheet.cells[key];
      if (!cell || cell.raw === '') {
        if (!cell?.style?.bg) continue;
      }
      const value = values?.get(key) ?? null;
      const style = cell?.style;
      const isError = value instanceof FormulaError;
      const text = cell ? formatValue(value, style) : '';
      const numeric = typeof value === 'number';
      cellsOut.push(
        <div
          key={key}
          className="absolute flex items-center overflow-hidden whitespace-nowrap px-1.5 text-[12px] leading-none"
          style={{
            left: colOffsets[c],
            top: r * DEFAULT_ROW_HEIGHT,
            width: colOffsets[c + 1] - colOffsets[c],
            height: DEFAULT_ROW_HEIGHT,
            justifyContent:
              style?.align === 'center'
                ? 'center'
                : style?.align === 'right' || (numeric && !style?.align)
                  ? 'flex-end'
                  : 'flex-start',
            fontWeight: style?.bold ? 600 : 400,
            fontStyle: style?.italic ? 'italic' : undefined,
            textDecoration:
              [style?.underline ? 'underline' : '', style?.strike ? 'line-through' : '']
                .filter(Boolean)
                .join(' ') || undefined,
            color: isError ? 'var(--destructive, #f87171)' : style?.color,
            backgroundColor: style?.bg,
          }}
          title={isError ? (value as FormulaError).detail ?? text : undefined}
        >
          {text}
        </div>
      );
    }
    rows.push(<React.Fragment key={r}>{cellsOut}</React.Fragment>);
  }

  // grid lines drawn as a repeating gradient — much cheaper than borders per cell
  const gridLines: React.CSSProperties = {
    backgroundImage:
      `repeating-linear-gradient(to bottom, transparent 0, transparent ${DEFAULT_ROW_HEIGHT - 1}px, var(--border) ${DEFAULT_ROW_HEIGHT - 1}px, var(--border) ${DEFAULT_ROW_HEIGHT}px)`,
  };

  const selRect = {
    left: colOffsets[norm.startCol],
    top: norm.startRow * DEFAULT_ROW_HEIGHT,
    width: colOffsets[norm.endCol + 1] - colOffsets[norm.startCol],
    height: (norm.endRow - norm.startRow + 1) * DEFAULT_ROW_HEIGHT,
  };
  const activeRect = {
    left: colOffsets[selection.startCol],
    top: selection.startRow * DEFAULT_ROW_HEIGHT,
    width: colOffsets[selection.startCol + 1] - colOffsets[selection.startCol],
    height: DEFAULT_ROW_HEIGHT,
  };

  const colHeaders: React.ReactNode[] = [];
  for (let c = firstCol; c <= lastCol; c++) {
    const isSel = c >= norm.startCol && c <= norm.endCol;
    colHeaders.push(
      <div
        key={c}
        className={`absolute flex h-full select-none items-center justify-center border-r border-border text-[10px] font-medium ${
          isSel ? 'bg-primary/15 text-primary-text' : 'text-muted-foreground'
        }`}
        style={{ left: colOffsets[c], width: colOffsets[c + 1] - colOffsets[c] }}
        onMouseDown={(e) => {
          if (e.button === 2) return;
          e.preventDefault();
          if (e.shiftKey) {
            onSelect({ ...selection, endRow: MAX_ROWS - 1, endCol: c });
          } else {
            onSelect({ startRow: 0, startCol: c, endRow: MAX_ROWS - 1, endCol: c });
            dragRef.current = { kind: 'cols', anchorRow: 0, anchorCol: c };
          }
        }}
        onContextMenu={(e) => onContextMenu(e, -1, c)}
      >
        {colName(c)}
        <div
          className="absolute right-0 top-0 h-full w-[5px] cursor-col-resize hover:bg-primary/40"
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            resizeRef.current = { col: c, startX: e.clientX, startWidth: colWidth(sheet, c) };
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            onResizeCol(c, DEFAULT_COL_WIDTH);
          }}
        />
      </div>
    );
  }

  const rowHeaders: React.ReactNode[] = [];
  for (let r = firstRow; r <= lastRow; r++) {
    const isSel = r >= norm.startRow && r <= norm.endRow;
    rowHeaders.push(
      <div
        key={r}
        className={`absolute flex w-full select-none items-center justify-center border-b border-border text-[10px] font-medium ${
          isSel ? 'bg-primary/15 text-primary-text' : 'text-muted-foreground'
        }`}
        style={{ top: r * DEFAULT_ROW_HEIGHT, height: DEFAULT_ROW_HEIGHT }}
        onMouseDown={(e) => {
          if (e.button === 2) return;
          e.preventDefault();
          if (e.shiftKey) {
            onSelect({ ...selection, endRow: r, endCol: MAX_COLS - 1 });
          } else {
            onSelect({ startRow: r, startCol: 0, endRow: r, endCol: MAX_COLS - 1 });
            dragRef.current = { kind: 'rows', anchorRow: r, anchorCol: 0 };
          }
        }}
        onContextMenu={(e) => onContextMenu(e, r, -1)}
      >
        {r + 1}
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden bg-background">
      {/* corner */}
      <div
        className="absolute left-0 top-0 z-30 border-b border-r border-border bg-card"
        style={{ width: ROW_HEADER_WIDTH, height: HEADER_HEIGHT }}
      />
      {/* column headers */}
      <div
        className="absolute top-0 z-20 overflow-hidden border-b border-border bg-card"
        style={{ left: ROW_HEADER_WIDTH, right: 0, height: HEADER_HEIGHT }}
      >
        <div className="relative h-full" style={{ width: totalWidth, transform: `translateX(${-scroll.left}px)` }}>
          {colHeaders}
        </div>
      </div>
      {/* row headers */}
      <div
        className="absolute left-0 z-20 overflow-hidden border-r border-border bg-card"
        style={{ top: HEADER_HEIGHT, bottom: 0, width: ROW_HEADER_WIDTH }}
      >
        <div className="relative w-full" style={{ height: totalHeight, transform: `translateY(${-scroll.top}px)` }}>
          {rowHeaders}
        </div>
      </div>
      {/* cells */}
      <div
        ref={scrollRef}
        className="absolute overflow-auto"
        style={{ left: ROW_HEADER_WIDTH, top: HEADER_HEIGHT, right: 0, bottom: 0 }}
        onScroll={handleScroll}
        onMouseDown={handleCellMouseDown}
        onDoubleClick={handleCellDoubleClick}
        onContextMenu={(e) => {
          const cell = cellFromEvent(e);
          if (cell) onContextMenu(e, cell.row, cell.col);
        }}
      >
        <div className="relative" style={{ width: totalWidth, height: totalHeight, ...gridLines }}>
          {/* vertical grid lines for visible columns */}
          {Array.from({ length: lastCol - firstCol + 1 }, (_, i) => {
            const c = firstCol + i;
            return (
              <div
                key={`v${c}`}
                className="absolute top-0 h-full w-px bg-border"
                style={{ left: colOffsets[c + 1] - 1 }}
              />
            );
          })}

          {/* selection */}
          <div
            className="pointer-events-none absolute z-10 border border-primary bg-primary/10"
            style={selRect}
          />
          <div
            className="pointer-events-none absolute z-10 border-2 border-primary"
            style={activeRect}
          />

          {rows}

          {/* cell editor */}
          {editing && (
            <div
              className="absolute z-20"
              style={{
                left: colOffsets[editing.col],
                top: editing.row * DEFAULT_ROW_HEIGHT,
                minWidth: colOffsets[editing.col + 1] - colOffsets[editing.col],
              }}
            >
              <input
                ref={editorRef}
                className="h-[26px] w-full min-w-full border-2 border-primary bg-background px-1.5 font-mono text-[12px] text-foreground outline-none"
                style={{ width: Math.max(colOffsets[editing.col + 1] - colOffsets[editing.col], editing.value.length * 7.5 + 20) }}
                value={editing.value}
                onChange={(e) => onEditingChange(e.target.value)}
                onKeyDown={handleEditorKeyDown}
                onBlur={() => onCommit('none')}
                spellCheck={false}
                autoComplete="off"
              />
              {autocomplete.length > 0 && (
                <div className="absolute left-0 top-full z-30 mt-0.5 w-72 overflow-hidden rounded-md border border-border bg-popover shadow-lg">
                  {autocomplete.map((name, i) => (
                    <button
                      key={name}
                      type="button"
                      className={`flex w-full items-baseline gap-2 px-2.5 py-1.5 text-left text-[11px] ${
                        i === autoIdx ? 'bg-primary/20 text-foreground' : 'text-muted-foreground'
                      }`}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        acceptAutocomplete(name);
                      }}
                    >
                      <span className="font-mono font-semibold text-primary-text">{name}</span>
                      <span className="truncate">{FUNCTION_DOCS[name]}</span>
                    </button>
                  ))}
                  <div className="border-t border-border px-2.5 py-1 text-[10px] text-muted-foreground">
                    ↑↓ to choose · Tab to insert
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
