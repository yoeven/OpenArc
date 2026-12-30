// A key the page left alone reaches the app menu. Synthetic keys carry no NSEvent and stop at the page, so press the item as macOS would.
module.exports = (Menu, accelerator, win) => {
  const find = menu => {
    for (const item of menu.items) {
      const found = item.submenu ? find(item.submenu) : item.accelerator === accelerator && item
      if (found) return found
    }
  }
  const item = find(Menu.getApplicationMenu())
  if (!item) throw Error('No menu item has ' + accelerator)
  item.click({ triggeredByAccelerator: true }, win)
}
