import type React from 'react';
import { wrappedNavigationIndex } from './list-navigation';

export const ENABLED_MENU_ITEM_SELECTOR =
  "[role='menuitem']:not(:disabled), [role='menuitemradio']:not(:disabled), [role='menuitemcheckbox']:not(:disabled)";

const MENU_NAVIGATION_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End']);

/** Roving focus over the enabled items of the menu panel the key was pressed
 *  in, wrapping at both ends. */
export function moveMenuItemFocus(event: React.KeyboardEvent<HTMLElement>): void {
  if (!MENU_NAVIGATION_KEYS.has(event.key)) return;
  const entries = [...event.currentTarget.querySelectorAll<HTMLElement>(ENABLED_MENU_ITEM_SELECTOR)];
  if (!entries.length) return;
  event.preventDefault();
  const current = Math.max(0, entries.indexOf(document.activeElement as HTMLElement));
  entries[wrappedNavigationIndex(event.key, current, entries.length, event.key === 'ArrowUp' ? -1 : 1)]?.focus();
}

/** Pointer position of a right-click. */
export function pointerMenuPoint(event: { clientX: number; clientY: number }): { x: number; y: number } {
  return { x: event.clientX, y: event.clientY };
}

/** Keyboard invocation has no pointer, so the menu opens under the ROW
 *  (keyboard menus anchor to the focused item). */
export function elementMenuPoint(element: Element | null): { x: number; y: number } {
  const rect = element?.getBoundingClientRect?.();
  return { x: (rect?.left ?? 0) + 8, y: rect?.bottom ?? 0 };
}

/** True for the two shortcuts every platform maps to "open the context menu". */
export function isContextMenuKey(event: { key: string; shiftKey: boolean }): boolean {
  return event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
}

/** Row handlers that open a context menu: at the pointer on right-click, under
 *  the row on Menu / Shift+F10. */
export function contextMenuRowProps(open: (point: { x: number; y: number }) => void) {
  return {
    onContextMenu(event: React.MouseEvent<HTMLElement>) {
      event.preventDefault();
      open(pointerMenuPoint(event));
    },
    onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
      if (!isContextMenuKey(event)) return;
      event.preventDefault();
      open(elementMenuPoint(event.currentTarget));
    },
  };
}
