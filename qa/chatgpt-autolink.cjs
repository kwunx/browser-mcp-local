// Minimal DOM structure observed in Chrome's ChatGPT composer. The globe has
// two nested noneditable spans and no text. No private classes or page code.
// Use native input events in tests and keep the caret at the editor's end,
// as the real editor does when it decorates newly inserted URL text.
function decorateInlineURL(input) {
  const document = input.ownerDocument;
  const selection = document.getSelection();
  const active = document.activeElement === input && selection.rangeCount === 1 && selection.isCollapsed;
  let atEnd = false;
  if (active && input.contains(selection.focusNode)) {
    const tail = selection.getRangeAt(0).cloneRange();
    tail.selectNodeContents(input);
    tail.setStart(selection.focusNode, selection.focusOffset);
    atEnd = tail.toString() === '';
  }
  const walker = document.createTreeWalker(input, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (node.parentElement.closest('[data-rich-text-generated-autolink]')) continue;
    const match = node.nodeValue.match(/https?:\/\/[^\s"<>\\)]+/);
    if (!match) continue;
    const url = node.splitText(match.index);
    url.splitText(match[0].length);
    const link = document.createElement('span');
    link.setAttribute('data-rich-text-generated-autolink', '');
    link.setAttribute('text-link-href', match[0]);
    const icon = document.createElement('span');
    icon.setAttribute('data-inline-url-icon', '');
    icon.className = 'ProseMirror-widget';
    icon.setAttribute('aria-hidden', 'true');
    icon.contentEditable = 'false';
    const glyph = document.createElement('span');
    glyph.contentEditable = 'false';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.append(document.createElementNS('http://www.w3.org/2000/svg', 'path'));
    glyph.append(svg);
    icon.append(glyph, document.createElement('span'));
    url.replaceWith(link);
    link.append(icon, url);
    if (atEnd) {
      selection.selectAllChildren(input);
      selection.collapseToEnd();
    }
    return link;
  }
}

module.exports = {decorateInlineURL};
