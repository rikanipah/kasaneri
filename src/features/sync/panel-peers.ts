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
    status.hidden = !state.running && !state.results.length;
    status.dataset.state = state.running ? 'running' : ok ? 'ok' : 'error';
    status.textContent = state.running ? t('测试中…') : ok ? t('已连接') : t('未连接');
    seen.textContent = format(Math.max(lastSeen, state.seen));
    test.disabled = !!state.running;
    lines.forEach(({ result }, i) => {
      const reply = state.results[i];
      result.textContent = reply?.message ?? '';
      result.className = reply && !reply.ok ? 'error' : '';
      result.hidden = !reply;
    });
  }
  test.onclick = () => {
    if (state.running) return;
    state.results = [];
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
