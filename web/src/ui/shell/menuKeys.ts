/**
 * Arrow keys for a kit Menu. Put it on an element around the Menu as onKeyDown.
 * Down and Up move through the items (Down on the button steps into the list), Home and End jump,
 * and Escape gives the focus back to the button instead of dropping it.
 */
export function menuKeys(event: KeyboardEvent): void {
  const box = event.currentTarget as HTMLElement;
  const trigger = box.querySelector<HTMLElement>('.menu-trigger');
  const items = [...box.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')];
  if (event.key === 'Escape') {
    if (items.length && box.contains(document.activeElement)) trigger?.focus();
    return;
  }
  if (!items.length) return;
  const at = items.indexOf(document.activeElement as HTMLElement);
  let next = -1;
  if (event.key === 'ArrowDown') next = at < 0 ? 0 : (at + 1) % items.length;
  else if (event.key === 'ArrowUp') next = at <= 0 ? items.length - 1 : at - 1;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = items.length - 1;
  if (next < 0) return;
  event.preventDefault();
  items[next]!.focus();
}
