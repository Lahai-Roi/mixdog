/** The model trigger a route label stands in for: the one beside it, in the
 *  card's row or the one-line composer's line. */
export function routeMenuTrigger(label: Element): HTMLElement | null {
  return (
    label
      .closest('.composer-model-line-controls, .composer-model-line')
      ?.querySelector<HTMLElement>('.model-trigger') ?? null
  );
}
