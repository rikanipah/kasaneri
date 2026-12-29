/** 分组推进层级优化。保存结果与续训令牌由 Worker 管理，停止时保留已完成组并中止未提交的训练。 */
import { t } from '../../core/i18n';
import type { ConfigPreview, StudyActionContracts } from '../../core/action-contracts-study';
import type { OptimizationBatchState, OptimizationDraftState } from '../../core/optimization-batch';
type Batch = OptimizationBatchState | OptimizationDraftState;
type Input = StudyActionContracts['optimizeBatchDraft']['input'];

function preferenceHint(text: string) {
  const node = document.createElement('p');
  node.className = 'preference-hint';
  node.textContent = text;
  return node;
}

export interface BatchView {
  busy: boolean;
  batch?: Batch;
  draftMode?: boolean;
  batchError?: string;
}

export interface BatchHost {
  current(): boolean;
  lock(): () => void;
  refresh(): Promise<void>;
  preview(summary: ConfigPreview['summary'], details: HTMLElement): Promise<boolean>;
}

function summary(batch: Batch) {
  const count = (status: 'staged' | 'applied' | 'skipped' | 'failed') =>
    batch.results.filter(r => r.status === status).length;
  if (count('staged'))
    return t(
      '待采用 {0} · 已采用 {1} · 跳过 {2} · 失败 {3}',
      count('staged'),
      count('applied'),
      count('skipped'),
      count('failed'),
    );
  return t('已采用 {0}/{1} · 跳过 {2} · 失败 {3}', count('applied'), batch.total, count('skipped'), count('failed'));
}

function results(batch: Batch) {
  const list = document.createElement('details');
  const title = document.createElement('summary');
  title.textContent = t('逐组结果（{0}）', batch.results.length);
  list.append(title);
  const labels = { staged: t('待采用'), applied: t('已采用'), skipped: t('已跳过'), failed: t('失败') };
  for (const row of batch.results) {
    list.append(preferenceHint([row.title, labels[row.status], row.reason].filter(Boolean).join(' · ')));
  }
  return list;
}

const unavailable = () => t('重排设置已变化，请重新打开设置后再试。');
const pending = (batch: Batch) => batch.phase !== 'done' && batch.phase !== 'idle';

function phaseNote(batch: Batch) {
  if (batch.phase === 'saving')
    return t('已确认，保存进度 {0}/{1}。继续后会先复核。', batch.completed ?? 0, batch.total);
  if (batch.phase === 'ready' || batch.phase === 'preview') return t('候选已暂存，继续后可预览整批变化。');
  return t('已保留进度，下一组：{0}', batch.nextTitle);
}

export function renderBatch(state: BatchView, reschedule: boolean, rerender: () => void, host?: BatchHost) {
  const root = document.createElement('div');
  root.className = 'preference-optimize';
  const current = () => !host || host.current();
  const request = (input: Input): Promise<Batch> =>
    reschedule
      ? window.reading.request<OptimizationDraftState>('optimizeBatchDraft', input)
      : window.reading.request<OptimizationBatchState>('optimizeBatch', input);
  const button = (label: string, click: () => void) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    el.disabled = state.busy;
    el.onclick = click;
    root.append(el);
    return el;
  };
  let stopped = false;
  const status = preferenceHint('');
  status.setAttribute('role', 'status');
  if (state.draftMode !== reschedule) {
    state.batch = undefined;
    state.batchError = '';
    state.draftMode = reschedule;
  }
  const existing = state.batch;
  const resume = existing && pending(existing);
  button(resume ? t('继续上次优化') : t('一键层级优化全部'), () => void run(resume ? 'resume' : 'start'));
  if (resume) button(t('放弃进度并重新优化'), () => void run('restart'));
  const stop = button(t('停止优化'), () => {
    stopped = true;
    stop.disabled = true;
    status.textContent = t('正在停止，已完成的组保留，未提交的组可继续训练。');
    void window.reading.cancelTraining?.().catch(error => {
      if (state.busy) status.textContent = error instanceof Error ? error.message : String(error);
    });
  });
  stop.hidden = true;
  stop.className = 'optimization-stop';
  root.append(status);
  status.textContent =
    state.batchError ||
    (resume
      ? phaseNote(existing)
      : reschedule
        ? t('先逐组训练，再预览整批到期日变化。确认后逐组保存，取消则不应用本批候选。')
        : t(
            '先优化全局默认参数，再自顶向下逐级优化各级牌组；每级汇总本级及全部子孙的有效复习历史，健康检查未通过或拟合未改善的组自动跳过。',
          ));
  if (existing && existing.phase !== 'idle') {
    root.append(preferenceHint((existing.phase === 'done' ? t('层级优化完成：') : '') + summary(existing)));
    if (existing.results.length) root.append(results(existing));
  }

  async function run(action: 'start' | 'resume' | 'restart') {
    if (state.busy || !current()) return;
    let unlock: (() => void) | undefined;
    let refresh = false;
    state.busy = true;
    try {
      unlock = host?.lock();
      state.batchError = '';
      status.textContent = t('正在读取牌组清单…');
      let batch = await request({ action: 'status' });
      state.batch = batch;
      if (!current()) return;
      if (!batch.enabled) {
        state.batchError = unavailable();
        return;
      }
      if (action === 'start') {
        if (pending(batch)) return;
        if (
          !reschedule &&
          !window.confirm(t('按全局、父牌组、子牌组的顺序优化并逐组保存。停止后可继续，已保存的参数会保留。开始优化？'))
        )
          return;
      } else {
        if (!pending(batch) || batch.token !== existing?.token) {
          state.batchError = t('进度已变化，请核对后再操作。');
          return;
        }
        if (action === 'restart') {
          if (!window.confirm(t('放弃上次进度并从头优化？已保存的参数不会撤销。'))) return;
          batch = await request({ action: batch.phase === 'saving' ? 'restart' : 'discard', token: batch.token });
          state.batch = batch;
          if (!current() || !batch.enabled || batch.phase !== 'idle') return;
        }
      }
      stop.hidden = false;
      refresh = true;
      batch = await request({ action: action === 'resume' ? 'resume' : 'start', token: batch.token });
      state.batch = batch;
      while (!stopped && current() && batch.enabled && pending(batch)) {
        if (batch.phase === 'ready') {
          status.textContent = t('正在计算整批到期日变化…');
          batch = await request({ action: 'preview', token: batch.token });
          if (batch.phase !== 'preview') throw Error(t('预览已失效，请重新预览。'));
        } else if (batch.phase === 'preview') {
          if (!batch.summary || !host?.preview) throw Error(t('预览已失效，请重新预览。'));
          const panel = document.createElement('div');
          panel.append(preferenceHint(summary(batch)), results(batch));
          const accept = await host.preview(batch.summary, panel);
          if (!current() || stopped) return;
          if (!accept) {
            state.batch = await request({ action: 'discard', token: batch.token });
            state.batchError = t('已取消，本批候选未应用。');
            return;
          }
          batch = await request({ action: 'confirm', token: batch.token });
        } else {
          const progress =
            batch.phase === 'saving'
              ? t('正在保存 {0}/{1}：{2}', (batch.completed ?? 0) + 1, batch.total, batch.nextTitle)
              : t('正在优化 {0}/{1}：{2}', batch.results.length + 1, batch.total, batch.nextTitle);
          status.textContent = progress + ' · ' + summary(batch);
          const next: Batch | { cancelled: true } = await window.reading.request(
            reschedule ? 'optimizeBatchDraft' : 'optimizeBatch',
            { action: 'step', token: batch.token },
          );
          if ('cancelled' in next) {
            state.batchError = t('已取消，已完成的组保留，可从当前组继续。');
            break;
          }
          batch = next;
        }
        state.batch = batch;
      }
      if (!batch.enabled) state.batchError = unavailable();
    } catch (reason) {
      state.batchError = reason instanceof Error ? reason.message : String(reason);
    } finally {
      try {
        if (refresh) await host?.refresh();
      } catch (reason) {
        state.batchError = reason instanceof Error ? reason.message : String(reason);
      }
      unlock?.();
      state.busy = false;
      if (host && !unlock) status.textContent = state.batchError || '';
      else if (current()) rerender();
    }
  }
  return root;
}
