import { useDropdownMenuContext } from '@astryxdesign/core/DropdownMenu';
import { useEffect, useRef } from 'react';

export function CanvasMenuDismissal(): React.JSX.Element {
  const closeMenu = useDropdownMenuContext()?.closeMenu;
  const marker = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const menu = marker.current?.closest('[role="menu"]');
    if (!menu || !closeMenu) return;

    const onPointerDown = (event: PointerEvent): void => {
      if (event.button !== 0 || !(event.target instanceof Node)) return;
      if (!menu.contains(event.target)) closeMenu();
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [closeMenu]);

  return <span ref={marker} hidden />;
}
