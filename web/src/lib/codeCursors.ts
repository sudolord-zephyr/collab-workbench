import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import * as Y from 'yjs';
import type { CollabConn } from './yroom';

type CodeEditor = monaco.editor.IStandaloneCodeEditor;

// 保留队员头像的色系，在两种深色编辑主题上提高光标的亮度和对比度。
const colors = new Map([
  ['#e74c3c', '#ff7f94'], ['#f39c12', '#ffd16b'], ['#27ae60', '#78ed98'],
  ['#2980b9', '#65ceff'], ['#8e44ad', '#c498ff'], ['#16a085', '#50efd4'],
  ['#d35400', '#ffa171'], ['#2c3e50', '#98aaff'], ['#c0392b', '#ff8bd9'],
  ['#7f8c8d', '#c9ef78'],
]);
const palette = [...colors.values()];

class PeerCaret implements monaco.editor.IContentWidget {
  private node = document.createElement('div');
  private label = document.createElement('span');
  private fade?: number;
  private lane = 0;

  constructor(private editor: CodeEditor, private id: number, public position: monaco.Position) {
    this.node.className = 'wb-peer-caret';
    this.node.append(this.label);
    editor.addContentWidget(this);
    this.reveal();
  }

  getId() { return 'wb-peer-' + this.id; }
  getDomNode() { return this.node; }
  getPosition() {
    return { position: this.position, preference: [monaco.editor.ContentWidgetPositionPreference.EXACT] };
  }

  afterRender(placement: monaco.editor.ContentWidgetPositionPreference | null) {
    if (placement == null) return;
    const x = parseFloat(this.node.style.left) - this.editor.getScrollLeft();
    const y = this.editor.getTopForPosition(this.position.lineNumber, this.position.column) - this.editor.getScrollTop();
    const { contentWidth, height } = this.editor.getLayoutInfo();
    const right = x > contentWidth / 2;
    const twoRows = y >= 20 && y + 44 < height;
    const column = twoRows ? Math.floor(this.lane / 2) : this.lane;
    this.node.classList.toggle('right-edge', right);
    this.node.classList.toggle('below', y < 20 || (twoRows && this.lane % 2 === 1));
    this.label.style.marginInlineStart = right ? '' : column * 68 + 'px';
    this.label.style.marginInlineEnd = right ? column * 68 + 'px' : '';
  }

  update(position: monaco.Position, name: string, color: string, lane: number, shared: boolean) {
    if (this.label.textContent !== name) this.label.textContent = name;
    this.label.style.maxWidth = shared ? '60px' : '';
    this.node.style.setProperty('--peer-color', color);
    if (!this.position.equals(position) || this.lane !== lane) {
      this.position = position;
      this.lane = lane;
      this.node.style.marginLeft = (lane * 3 - 1) + 'px';
      this.editor.layoutContentWidget(this);
      this.reveal();
    }
  }

  reveal() {
    this.node.classList.add('show-name');
    window.clearTimeout(this.fade);
    this.fade = window.setTimeout(() => this.node.classList.remove('show-name'), 3200);
  }

  dispose() {
    window.clearTimeout(this.fade);
    this.editor.removeContentWidget(this);
  }
}

// y-monaco 在选择变化时自动发布相对位置。初次打开空文件或切回代码页时也要发布一次。
export function setCodeActive(conn: CollabConn, editor: CodeEditor, active: boolean) {
  const model = editor.getModel();
  const selection = editor.getSelection();
  const code = conn.ydoc.getText('code');
  if (!model || !selection) return;
  const relative = (p: monaco.Position) => Y.createRelativePositionFromTypeIndex(code, model.getOffsetAt(p));
  conn.awareness.setLocalState({
    ...conn.awareness.getLocalState(), codeActive: active,
    selection: active ? { anchor: relative(selection.getSelectionStart()), head: relative(selection.getPosition()) } : null,
  });
}

export function bindCodeCursors(editor: CodeEditor, host: HTMLElement, conn: CollabConn) {
  const { awareness, ydoc } = conn;
  const code = ydoc.getText('code');
  const model = editor.getModel()!;
  const carets = new Map<number, PeerCaret>();
  const styles = document.createElement('style');
  host.dataset.cursorRoom = String(ydoc.clientID);
  host.append(styles);
  const scope = '[data-cursor-room="' + ydoc.clientID + '"]';
  let frame = 0;
  const render = () => {
    frame = 0;
    const remaining = new Set(carets.keys());
    const byPosition = new Map<number, { id: number; name: string; color: string }[]>();
    const used = new Set<string>();
    const css: string[] = [];
    // 同色头像或同一昵称的不同设备按 clientID 稳定分配备用颜色，不依赖到达顺序。
    const peers = [...awareness.getStates()].sort(([a], [b]) => a - b);
    for (const [id, state] of peers) {
      if (!Number.isSafeInteger(id) || !state?.user || state.codeActive === false) continue;
      const preferred = colors.get(String(state.user.color).toLowerCase());
      const color = preferred && !used.has(preferred) ? preferred : palette.find(c => !used.has(c))
        ?? 'hsl(' + Math.round((used.size * 137.508) % 360) + ' 90% 72%)';
      used.add(color);
      if (id === ydoc.clientID) {
        host.style.setProperty('--my-caret', color);
        continue;
      }
      if (!state.selection?.head) continue;
      const head = Y.createAbsolutePositionFromRelativePosition(state.selection.head, ydoc);
      if (!head || head.type !== code) continue;
      const group = byPosition.get(head.index) ?? [];
      group.push({ id, name: String(state.user.name || '队友').slice(0, 20), color });
      byPosition.set(head.index, group);
    }
    for (const [index, group] of byPosition) {
      const position = model.getPositionAt(index);
      group.forEach(({ id, name, color }, lane) => {
        let caret = carets.get(id);
        if (!caret) {
          caret = new PeerCaret(editor, id, position);
          carets.set(id, caret);
        }
        caret.update(position, name, color, lane, group.length > 1);
        remaining.delete(id);
        // 选区的位置与折行由 y-monaco 维护。样式只含数字 ID 和本地调色板。
        css.push(scope + '[data-sync="open"] .yRemoteSelection-' + id + '{background:' + color + ';opacity:.26;border-radius:2px}');
      });
    }
    for (const id of remaining) {
      carets.get(id)?.dispose();
      carets.delete(id);
    }
    const rules = css.join('\n');
    if (styles.textContent !== rules) styles.textContent = rules;
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(render); };
  const hover = editor.onMouseMove(({ target }) => {
    const p = target.position;
    if (!p) return;
    for (const cursor of carets.values()) {
      if (p.lineNumber === cursor.position.lineNumber && Math.abs(p.column - cursor.position.column) <= 1) cursor.reveal();
    }
  });
  awareness.on('change', schedule);
  code.observe(schedule);
  schedule();
  return () => {
    cancelAnimationFrame(frame);
    hover.dispose();
    awareness.off('change', schedule);
    code.unobserve(schedule);
    for (const caret of carets.values()) caret.dispose();
    styles.remove();
    host.style.removeProperty('--my-caret');
    delete host.dataset.cursorRoom;
  };
}
