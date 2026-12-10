// Test-only entry point, bundled with Lexical 0.49.0. See README.md.
import * as L from 'lexical';
import {registerPlainText} from '@lexical/plain-text';

export function create(node) {
  const editor = L.createEditor({namespace: 'adapter-test', onError: error => { throw error; }});
  registerPlainText(editor);
  editor.setRootElement(node);
  const reset = (text = '') => editor.update(() => {
    const root = L.$getRoot();
    root.clear();
    for (const line of text.split('\n')) {
      const paragraph = L.$createParagraphNode();
      if (line) paragraph.append(L.$createTextNode(line));
      root.append(paragraph);
    }
    root.selectEnd();
  }, {discrete: true});
  reset();
  // Harness's composer projection uses one LF between paragraphs, whereas
  // Lexical's generic root text projection adds a paragraph separator twice.
  return {reset, text: () => editor.getEditorState().read(() =>
    L.$getRoot().getChildren().map(node => node.getTextContent()).join('\n'))};
}
