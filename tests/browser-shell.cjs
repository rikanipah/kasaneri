const path = require('node:path');
const { build } = require('esbuild');
// The shell is simulated. Use the real menu, footer, dialog, application callbacks and database worker.
async function ui() {
  const { outputFiles } = await build({
    bundle: true,
    platform: 'node',
    write: false,
    format: 'cjs',
    stdin: {
      resolveDir: path.resolve(__dirname, '../src/ui'),
      contents: `
   export {gradeTreeCard} from './workspace/session-actions';
   export {bindAppShortcuts} from './workspace/app-shortcuts';
   export {showContextMenu} from './primitives/context-menu';
   export {createAppBrowser} from './workspace/app-browser';
   export {bindBrowserFooter,highlightBrowserSelection,mountBrowserShell} from './browser/browser-layout';`,
    },
    plugins: [
      {
        name: 'browser-shell',
        setup(b) {
          b.onResolve({ filter: /^\.\.\/preferences$/ }, args =>
            args.importer.endsWith('app-shortcuts.ts')
              ? { path: path.resolve(__dirname, '../src/ui/preferences/shortcuts.ts') }
              : undefined,
          );
          b.onResolve({ filter: /^\.\.\/editor$/ }, args =>
            args.importer.endsWith('app-shortcuts.ts') ? { path: args.path, namespace: 'shortcut-editor' } : undefined,
          );
          b.onLoad({ filter: /.*/, namespace: 'shortcut-editor' }, () => ({
            contents: "export const toggleWrap = () => { throw Error('Unexpected editor action'); }; export const toggleCellInline = toggleWrap;",
          }));
          b.onResolve({ filter: /^\.\.\/(browser|primitives)$/ }, args => ({ path: args.path, namespace: 'shell' }));
          b.onLoad({ filter: /.*/, namespace: 'shell' }, args => ({
            resolveDir: path.resolve(__dirname, '../src/ui'),
            contents:
              args.path === '../browser'
                ? 'export class CardBrowser {constructor(a,b,c,actions){this.actions=actions}};export const chooseMoveFolder=()=>{};'
                : "export * from './primitives/context-menu';export * from './primitives/enroll-choice';",
          }));
        },
      },
    ],
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}
function mock(t) {
  const elements = new Map(),
    dialogs = [];
  const el = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  let choice;
  class Element {
    children = [];
    dataset = {};
    style = {};
    classList = { add() {}, toggle() {} };
    events = {};
    append(...nodes) {
      this.children.push(...nodes);
    }
    replaceChildren(...nodes) {
      this.children = nodes;
    }
    setAttribute() {}
    remove() {}
    querySelector() {
      return this.children[0];
    }
    addEventListener(k, v) {
      this.events[k] = v;
    }
    close() {
      this.events.close();
    }
    showModal() {
      dialogs.push(this.children[1].textContent);
      this.children[2].children.find(b => b.dataset.memoryChoice === choice).onclick();
    }
  }
  for (const [k, v] of Object.entries({
    innerWidth: 1200,
    innerHeight: 900,
    document: { body: new Element(), createElement: () => new Element(), getElementById: el },
  })) {
    const prior = globalThis[k];
    globalThis[k] = v;
    t.after(() => {
      if (prior === undefined) delete globalThis[k];
      else globalThis[k] = prior;
    });
  }
  return {
    dialogs,
    el,
    choose: value => {
      choice = value;
    },
  };
}
module.exports = { ui, mock };
