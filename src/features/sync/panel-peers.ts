/** 仅在用户点击时测试已登记的设备地址。 */
import { errorText } from '../../core/errors';
import { t } from '../../core/i18n';

type Probe = { ok: boolean; message: string };
const tests = new Map<string, { results: Probe[]; seen: number; running?: Promise<void> }>();

/** 同一设备重绘时接回在途测试。仅保留最近使用的设备，不让轮询清掉逐地址结果。 */
export function connectionTest(id: string, addresses: string[], lastSeen: number, format: (at: number) => string) {
  const key = JSON.stringify([id, addresses]);
  const state = tests.get(key) ?? { results: [], seen: 0, running: undefined };
  tests.set(key, state);
  if (tests.size > 100) tests.delete(tests.keys().next().value!);
  const test = document.createElement('button');
  test.type = 'button';
  test.textContent = t('测试连接');
  const status = document.createElement('span');
  status.className = 'phase';
  status.setAttribute('role', 'status');
  const seen = document.createElement('span');
  const lines = addresses.map(address => {
    const line = document.createElement('div');
    line.className = 'peer-line';
    const label = document.createElement('span');
    label.textContent = address;
    const result = document.createElement('small');
    line.append(label, result);
    return { line, result };
  });
  function render() {
    const ok = state.results.some(r => r.ok);
    const hasResults = state.results.length > 0;
    status.hidden = !state.running && !hasResults;
    if (hasResults) {
      status.dataset.state = ok ? 'ok' : 'error';
      status.textContent = ok ? t('已连接') : t('未连接');
    } else if (state.running) {
      status.dataset.state = 'running';
      status.textContent = t('测试中…');
    }
    seen.textContent = format(Math.max(lastSeen, state.seen));
    test.setAttribute('aria-busy', String(!!state.running));
    lines.forEach(({ result }, i) => {
      const reply = state.results[i];
      if (reply) {
        result.textContent = reply.message;
        result.className = !reply.ok ? 'error' : '';
        result.hidden = false;
      } else if (!state.running) {
        result.textContent = '';
        result.className = '';
        result.hidden = true;
      }
    });
  }
  test.onclick = () => {
    if (state.running) return;
    state.running = Promise.all(
      addresses.map(async address => {
        try {
          return await window.syncControls!.syncTestPeer(address);
        } catch (error) {
          return { ok: false, message: errorText(error) };
        }
      }),
    ).then(results => {
      state.results = results;
      if (results.some(r => r.ok)) state.seen = Date.now();
      state.running = undefined;
    });
    render();
    void state.running.then(render);
  };
  render();
  void state.running?.then(render);
  return { test, status, seen, lines: lines.map(({ line }) => line) };
}
