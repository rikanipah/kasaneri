/** 将卡片内容冲突渲染为编辑卡片风格左右对比视图，按段落标红差异；版本选择由外部负责。 */
import { getLocale, t } from '../../core/i18n';
import type { ContentVersion, SyncConflictItem } from '../../core/model';
import { CONFLICT_DIFF_CLASS, diffParagraphs, renderParagraphRegion } from './sync-conflicts-paragraphs';

type ContentItem = Extract<SyncConflictItem, { kind: 'content' }>;

const fmtShortTime = (at?: number | null) =>
  at && Number.isFinite(at) && at > 0
    ? new Date(at).toLocaleString(getLocale(), {
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : '—';

/** 右侧标签优先使用对端设备名；未提供时退回版本编号。 */
function remoteVersionLabel(version: ContentVersion, idx: number): string {
  const device =
    'originDeviceName' in version && typeof version.originDeviceName === 'string'
      ? version.originDeviceName.trim()
      : '';
  return device || t('版本 {0}', idx + 1);
}

export function renderContentCompare(
  item: ContentItem,
  mismatched: boolean,
  onChoose: (label: string, versionId: string) => HTMLButtonElement,
): HTMLElement {
  const wrap = document.createElement('div');
  const tagged = item.versions.map((version, idx) => ({
    version,
    label: version.id === item.localVersionId ? t('本机版本') : remoteVersionLabel(version, idx),
    isLocal: version.id === item.localVersionId,
  }));
  const localEntry = tagged.find(v => v.isLocal) ?? tagged[0];
  const remoteEntry = tagged.find(v => v !== localEntry) ?? localEntry;

  const grid = document.createElement('div');
  grid.className = 'sync-compare-grid sync-editor-grid';
  wrap.append(grid);

  const lv = localEntry.version.value;
  const rv = remoteEntry.version.value;
  const isCloze = lv?.kind === 'cloze' || rv?.kind === 'cloze' || Boolean(lv?.answer?.trim() || rv?.answer?.trim());
  const contentDiff = diffParagraphs(lv?.content ?? '', rv?.content ?? '');
  const answerDiff = diffParagraphs(lv?.answer ?? '', rv?.answer ?? '');
  const titleDiff = (lv?.title ?? '') !== (rv?.title ?? '');
  const priorityDiff = (lv?.priority ?? null) !== (rv?.priority ?? null);

  const buildPane = (entry: (typeof tagged)[number], isLocalSide: boolean, cDiff: Set<number>, aDiff: Set<number>) => {
    const pane = document.createElement('details');
    pane.className = 'sync-compare-pane sync-editor-pane ' + (isLocalSide ? 'is-local' : 'is-remote');
    pane.open = true;
    const summary = document.createElement('summary');
    summary.textContent = entry.label;
    pane.append(summary);

    const val = entry.version.value;
    const meta = document.createElement('div');
    meta.className = 'sync-editor-meta';
    if (val) {
      const titleEl = document.createElement('span');
      titleEl.className = 'sync-editor-title' + (titleDiff ? ` is-diff ${CONFLICT_DIFF_CLASS}` : '');
      titleEl.textContent = val.title || t('未命名');
      meta.append(titleEl);
    }
    const timeEl = document.createElement('small');
    timeEl.className = 'sync-editor-time';
    timeEl.textContent = fmtShortTime(entry.version.createdAt);
    meta.append(timeEl);
    if (val && priorityDiff && val.priority !== null) {
      const prioEl = document.createElement('span');
      prioEl.className = `sync-editor-prio is-diff ${CONFLICT_DIFF_CLASS}`;
      prioEl.textContent = t('优先度 {0}', val.priority);
      meta.append(prioEl);
    }
    pane.append(meta);

    if (val) {
      const canvas = document.createElement('div');
      canvas.className = 'sync-conflict-detail sync-editor-canvas';
      canvas.append(renderParagraphRegion(val.content ?? '', cDiff, { isAnswer: false }));
      if (isCloze) {
        const hr = document.createElement('hr');
        hr.className = 'sync-editor-divider';
        canvas.append(hr, renderParagraphRegion(val.answer ?? '', aDiff, { isAnswer: true }));
      }
      pane.append(canvas);
    } else {
      const del = document.createElement('div');
      del.className = 'sync-conflict-detail sync-editor-canvas is-deleted';
      del.textContent = t('该版本删除卡片');
      pane.append(del);
    }

    if (val || !mismatched) {
      const foot = document.createElement('div');
      foot.className = 'sync-compare-pane-foot';
      foot.append(onChoose(entry.label, entry.version.id));
      pane.append(foot);
    }
    return pane;
  };

  grid.replaceChildren(
    buildPane(localEntry, true, contentDiff.leftDiff, answerDiff.leftDiff),
    buildPane(remoteEntry, false, contentDiff.rightDiff, answerDiff.rightDiff),
  );
  return wrap;
}
