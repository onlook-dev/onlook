/** A library control stays in the tab order while disabled, so it says so with `aria-disabled`; a native one still uses `disabled`. */
export function isControlDisabled(element: Element | null | undefined): boolean | undefined {
  return element?.matches(':disabled, [aria-disabled="true"]');
}
