import { useCallback, useState } from 'react';
import { TILE_SIZE_KEY, TILE_SIZES } from './studio-pane-support';

/** Gallery density (top-right control), remembered across sessions. */
export function useStudioTileSize(): [number, (next: number) => void] {
  const [tileSize, setTileSize] = useState<number>(() => {
    const stored = Number(window.localStorage.getItem(TILE_SIZE_KEY));
    return TILE_SIZES.includes(stored as (typeof TILE_SIZES)[number]) ? stored : TILE_SIZES[1];
  });
  const updateTileSize = useCallback((next: number) => {
    setTileSize(next);
    try {
      window.localStorage.setItem(TILE_SIZE_KEY, String(next));
    } catch {
      // Density is a convenience.
    }
  }, []);
  return [tileSize, updateTileSize];
}
