type Child = Node | string | null | undefined | false

/** Creates an element. Attribute values of `false`, `null` or `undefined` are left out. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string | boolean | null | undefined> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes)) {
    if (value === false || value === null || value === undefined) {
      continue
    }
    element.setAttribute(name, value === true ? '' : value)
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) {
      element.append(child)
    }
  }
  return element
}

export function icon(name: string): HTMLElement {
  return h('i', { class: `codicon codicon-${name}`, 'aria-hidden': 'true' })
}

export function button(
  options: { icon?: string; label?: string; title: string; class?: string },
  onClick: (event: MouseEvent) => void,
): HTMLButtonElement {
  const element = h(
    'button',
    { type: 'button', class: options.class ?? 'ld-button', title: options.title, 'aria-label': options.title },
    options.icon ? icon(options.icon) : null,
    options.label ? h('span', {}, options.label) : null,
  )
  // Keep the editor's selection when a button is pressed.
  element.addEventListener('mousedown', (event) => event.preventDefault())
  element.addEventListener('click', onClick)
  return element
}
