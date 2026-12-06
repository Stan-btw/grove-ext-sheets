/// <reference types="vite/client" />

declare module '@grove/ui' {
  import type { ComponentType, ReactNode } from 'react';
  export interface ContextMenuEntry {
    type?: 'item' | 'separator' | 'submenu' | 'header';
    label?: string;
    icon?: ReactNode;
    sfSymbol?: string;
    shortcut?: string;
    disabled?: boolean;
    danger?: boolean;
    onClick?: () => void;
    items?: ContextMenuEntry[];
  }
  export const WindowFrame: ComponentType<any>;
  export const WindowStatusBar: ComponentType<any>;
  export const BentoHeader: ComponentType<any>;
  export const BentoStatRail: ComponentType<any>;
  export const BentoStatCell: ComponentType<any>;
  export const BentoPanel: ComponentType<any>;
  export const BentoCard: ComponentType<any>;
  export const Button: ComponentType<any>;
  export const Input: ComponentType<any>;
  export const Badge: ComponentType<any>;
  export const Switch: ComponentType<any>;
  export const Separator: ComponentType<any>;
  export const ContextMenu: ComponentType<any>;
  export function openNativeContextMenu(entries: ContextMenuEntry[]): Promise<boolean>;
  export function useToast(): { toast: (message: string, kind?: string) => void };
  export function useI18n(): { locale: string; t: (key: string) => string };
  export function cn(...inputs: unknown[]): string;
}

interface Window {
  grove?: Record<string, any>;
}
