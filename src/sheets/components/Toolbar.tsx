/**
 * Grove Sheets — formatting toolbar.
 */

import React, { useRef } from 'react';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Download,
  Eraser,
  Italic,
  Minus,
  PaintBucket,
  Plus,
  Redo2,
  Strikethrough,
  Type,
  Underline,
  Undo2,
  Upload,
} from 'lucide-react';
import { CellStyle, NumberFormat } from '../model/types';

interface ToolbarProps {
  activeStyle: CellStyle;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onToggle: (key: 'bold' | 'italic' | 'underline' | 'strike') => void;
  onAlign: (align: 'left' | 'center' | 'right') => void;
  onColor: (key: 'color' | 'bg', value: string | undefined) => void;
  onFormat: (format: NumberFormat) => void;
  onDecimals: (delta: number) => void;
  onClearFormatting: () => void;
  onImportCsv: (file: File) => void;
  onExportCsv: () => void;
}

function ToolButton({
  active,
  disabled,
  title,
  onClick,
  children,
}: {
  active?: boolean;
  disabled?: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={`flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors
        hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-35
        ${active ? 'bg-primary/20 text-primary-text' : ''}`}
    >
      {children}
    </button>
  );
}

function Divider() {
  return <div className="mx-1 h-4 w-px bg-border" />;
}

const FORMAT_OPTIONS: { value: NumberFormat; label: string; title: string }[] = [
  { value: 'auto', label: 'Auto', title: 'Automatic format' },
  { value: 'number', label: '1.00', title: 'Number' },
  { value: 'currency', label: '€', title: 'Currency' },
  { value: 'percent', label: '%', title: 'Percent' },
];

export function Toolbar({
  activeStyle,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onToggle,
  onAlign,
  onColor,
  onFormat,
  onDecimals,
  onClearFormatting,
  onImportCsv,
  onExportCsv,
}: ToolbarProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const textColorRef = useRef<HTMLInputElement>(null);
  const bgColorRef = useRef<HTMLInputElement>(null);

  return (
    <div className="flex h-9 flex-shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border bg-card px-2">
      <ToolButton title="Undo (⌘Z)" disabled={!canUndo} onClick={onUndo}>
        <Undo2 size={14} />
      </ToolButton>
      <ToolButton title="Redo (⌘⇧Z)" disabled={!canRedo} onClick={onRedo}>
        <Redo2 size={14} />
      </ToolButton>

      <Divider />

      <ToolButton title="Bold (⌘B)" active={!!activeStyle.bold} onClick={() => onToggle('bold')}>
        <Bold size={14} />
      </ToolButton>
      <ToolButton title="Italic (⌘I)" active={!!activeStyle.italic} onClick={() => onToggle('italic')}>
        <Italic size={14} />
      </ToolButton>
      <ToolButton title="Underline (⌘U)" active={!!activeStyle.underline} onClick={() => onToggle('underline')}>
        <Underline size={14} />
      </ToolButton>
      <ToolButton title="Strikethrough" active={!!activeStyle.strike} onClick={() => onToggle('strike')}>
        <Strikethrough size={14} />
      </ToolButton>

      <Divider />

      <ToolButton title="Text color" onClick={() => textColorRef.current?.click()}>
        <span className="relative">
          <Type size={14} />
          <span
            className="absolute -bottom-1 left-0 h-[3px] w-full rounded-sm"
            style={{ background: activeStyle.color ?? 'var(--muted-foreground)' }}
          />
        </span>
      </ToolButton>
      <input
        ref={textColorRef}
        type="color"
        className="hidden"
        value={activeStyle.color ?? '#e2e8f0'}
        onChange={(e) => onColor('color', e.target.value)}
      />
      <ToolButton title="Fill color" onClick={() => bgColorRef.current?.click()}>
        <span className="relative">
          <PaintBucket size={14} />
          <span
            className="absolute -bottom-1 left-0 h-[3px] w-full rounded-sm"
            style={{ background: activeStyle.bg ?? 'var(--muted-foreground)' }}
          />
        </span>
      </ToolButton>
      <input
        ref={bgColorRef}
        type="color"
        className="hidden"
        value={activeStyle.bg ?? '#1e293b'}
        onChange={(e) => onColor('bg', e.target.value)}
      />
      <ToolButton title="Clear formatting" onClick={onClearFormatting}>
        <Eraser size={14} />
      </ToolButton>

      <Divider />

      <ToolButton title="Align left" active={activeStyle.align === 'left'} onClick={() => onAlign('left')}>
        <AlignLeft size={14} />
      </ToolButton>
      <ToolButton title="Align center" active={activeStyle.align === 'center'} onClick={() => onAlign('center')}>
        <AlignCenter size={14} />
      </ToolButton>
      <ToolButton title="Align right" active={activeStyle.align === 'right'} onClick={() => onAlign('right')}>
        <AlignRight size={14} />
      </ToolButton>

      <Divider />

      <div className="flex items-center gap-0.5 rounded-md bg-background/60 p-0.5">
        {FORMAT_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            title={opt.title}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onFormat(opt.value)}
            className={`h-6 rounded px-2 text-[10px] font-medium transition-colors ${
              (activeStyle.format ?? 'auto') === opt.value
                ? 'bg-primary/20 text-primary-text'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>
      <ToolButton title="Decrease decimals" onClick={() => onDecimals(-1)}>
        <Minus size={13} />
      </ToolButton>
      <ToolButton title="Increase decimals" onClick={() => onDecimals(1)}>
        <Plus size={13} />
      </ToolButton>

      <div className="flex-1" />

      <ToolButton title="Import CSV" onClick={() => fileRef.current?.click()}>
        <Upload size={14} />
      </ToolButton>
      <input
        ref={fileRef}
        type="file"
        accept=".csv,.tsv,.txt"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onImportCsv(file);
          e.target.value = '';
        }}
      />
      <ToolButton title="Export sheet as CSV" onClick={onExportCsv}>
        <Download size={14} />
      </ToolButton>
    </div>
  );
}
