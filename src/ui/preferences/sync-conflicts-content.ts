/** 将卡片内容冲突渲染为编辑卡片风格左右对比视图，仅在差异处标色并支持多版本切换。 */
import { getLocale, t } from '../../core/i18n';
import type { SyncConflictItem } from '../../core/model';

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

/** 计算两段行文本的精确差异行下标集合（跳过共同前后缀并用 LCS 对齐中段）。 */
function diffLineIndices(leftLines: string[], rightLines: string[]): { leftDiff: Set<number>; rightDiff: Set<number> } {
  let prefix = 0;
  while (prefix < leftLines.length && prefix < rightLines.length && leftLines[prefix] === rightLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < leftLines.length - prefix &&
    suffix < rightLines.length - prefix &&
    leftLines[leftLines.length - 1 - suffix] === rightLines[rightLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const leftDiff = new Set<number>();
  const rightDiff = new Set<number>();
  const aLen = leftLines.length - prefix - suffix;
  const bLen = rightLines.length - prefix - suffix;
  if (aLen <= 0 && bLen <= 0) return { leftDiff, rightDiff };
  if (aLen * bLen <= 40000) {
    const dp: number[][] = Array.from({ length: aLen + 1 }, () => new Array<number>(bLen + 1).fill(0));
    for (let i = aLen - 1; i >= 0; i--) {
      for (let j = bLen - 1; j >= 0; j--) {
        dp[i][j] =
          leftLines[prefix + i] === rightLines[prefix + j]
            ? dp[i + 1][j + 1] + 1
            : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < aLen && j < bLen) {
      if (leftLines[prefix + i] === rightLines[prefix + j]) {
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        leftDiff.add(prefix + i);
        i++;
      } else {
        rightDiff.add(prefix + j);
        j++;
      }
    }
    while (i < aLen) leftDiff.add(prefix + i++);
    while (j < bLen) rightDiff.add(prefix + j++);
    return { leftDiff, rightDiff };
  }
  for (let i = prefix; i < leftLines.length - suffix; i++) leftDiff.add(i);
  for (let j = prefix; j < rightLines.length - suffix; j++) rightDiff.add(j);
  return { leftDiff, rightDiff };
}

function renderEditorRegion(lines: string[], diffSet: Set<number>, diffClass: string, isAnswer = false): HTMLElement {
  const region = document.createElement('div');
  region.className = 'sync-editor-region' + (isAnswer ? ' is-answer' : '');
  lines.forEach((lineText, idx) => {
    const row = document.createElement('div');
    row.className = 'sync-diff-line' + (diffSet.has(idx) ? ' ' + diffClass : '');
    row.textContent = lineText || ' ';
    region.append(row);
  });
  return region;
}

export function renderContentCompare(
  item: ContentItem,
  mismatched: boolean,
  onChoose: (label: string, versionId: string) => HTMLButtonElement,
): HTMLElement {
  const wrap = document.createElement('div');
  const tagged = item.versions.map((version, idx) => ({
    version,
    label: version.id === item.localVersionId ? t('本机版本') : t('版本 {0}', idx + 1),
    isLocal: version.id === item.localVersionId,
  }));
  const localEntry = tagged.find(v => v.isLocal) ?? tagged[0];
  const remoteEntries = tagged.filter(v => v !== localEntry);
  if (!remoteEntries.length) remoteEntries.push(localEntry);
  let selectedRemoteIdx = 0;

  const grid = document.createElement('div');
  grid.className = 'sync-compare-grid sync-editor-grid';
  wrap.append(grid);

  const renderPair = () => {
    const remoteEntry = remoteEntries[selectedRemoteIdx] ?? remoteEntries[0];
    const lv = localEntry.version.value;
    const rv = remoteEntry.version.value;
    const isCloze = lv?.kind === 'cloze' || rv?.kind === 'cloze' || Boolean(lv?.answer?.trim() || rv?.answer?.trim());
    const lContent = (lv?.content ?? '').split('\n');
    const rContent = (rv?.content ?? '').split('\n');
    const contentDiff = diffLineIndices(lContent, rContent);
    const lAnswer = (lv?.answer ?? '').split('\n');
    const rAnswer = (rv?.answer ?? '').split('\n');
    const answerDiff = diffLineIndices(lAnswer, rAnswer);
    const titleDiff = (lv?.title ?? '') !== (rv?.title ?? '');
    const priorityDiff = (lv?.priority ?? null) !== (rv?.priority ?? null);

    const buildPane = (
      entry: (typeof tagged)[number],
      isLocalSide: boolean,
      cLines: string[],
      cDiff: Set<number>,
      aLines: string[],
      aDiff: Set<number>,
    ) => {
      const pane = document.createElement('details');
      pane.className = 'sync-compare-pane sync-editor-pane ' + (isLocalSide ? 'is-local' : 'is-remote');
      pane.open = true;
      const summary = document.createElement('summary');
      summary.textContent = entry.label;
      pane.append(summary);

      if (!isLocalSide && remoteEntries.length > 1) {
        const switcher = document.createElement('div');
        switcher.className = 'sync-version-switcher';
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'sync-version-toggle';
        const list = document.createElement('div');
        list.className = 'sync-version-list';
        list.hidden = true;
        const updateToggleText = () => {
          toggle.textContent = list.hidden
            ? t('展开切换冲突版本（共 {0} 个）', remoteEntries.length)
            : t('收起版本列表');
        };
        updateToggleText();
        toggle.onclick = () => {
          list.hidden = !list.hidden;
          updateToggleText();
        };
        remoteEntries.forEach((cand, idx) => {
          const itemBtn = document.createElement('button');
          itemBtn.type = 'button';
          itemBtn.className = 'sync-version-option' + (idx === selectedRemoteIdx ? ' is-active' : '');
          const when = cand.version.createdAt ? ` · ${fmtShortTime(cand.version.createdAt)}` : '';
          itemBtn.textContent = `${cand.label}${when}`;
          itemBtn.onclick = () => {
            selectedRemoteIdx = idx;
            renderPair();
          };
          list.append(itemBtn);
        });
        switcher.append(toggle, list);
        pane.append(switcher);
      }

      const val = entry.version.value;
      const diffClass = isLocalSide ? 'is-local-diff' : 'is-remote-diff';
      const meta = document.createElement('div');
      meta.className = 'sync-editor-meta';
      if (val) {
        const titleEl = document.createElement('span');
        titleEl.className = 'sync-editor-title' + (titleDiff ? ` is-diff ${diffClass}` : '');
        titleEl.textContent = val.title || t('未命名');
        meta.append(titleEl);
        if (entry.version.createdAt) {
          const timeEl = document.createElement('small');
          timeEl.className = 'sync-editor-time';
          timeEl.textContent = fmtShortTime(entry.version.createdAt);
          meta.append(timeEl);
        }
        if (priorityDiff && val.priority !== null) {
          const prioEl = document.createElement('span');
          prioEl.className = `sync-editor-prio is-diff ${diffClass}`;
          prioEl.textContent = t('优先度 {0}', val.priority);
          meta.append(prioEl);
        }
        pane.append(meta);

        const canvas = document.createElement('div');
        canvas.className = 'sync-conflict-detail sync-editor-canvas';
        canvas.append(renderEditorRegion(cLines, cDiff, diffClass, false));
        if (isCloze) {
          const hr = document.createElement('hr');
          hr.className = 'sync-editor-divider';
          canvas.append(hr, renderEditorRegion(aLines, aDiff, diffClass, true));
        }
        pane.append(canvas);
      } else {
        const del = document.createElement('div');
        del.className = `sync-conflict-detail sync-editor-canvas is-deleted ${diffClass}`;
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
      buildPane(localEntry, true, lContent, contentDiff.leftDiff, lAnswer, answerDiff.leftDiff),
      buildPane(remoteEntry, false, rContent, contentDiff.rightDiff, rAnswer, answerDiff.rightDiff),
    );
  };

  renderPair();
  return wrap;
}
