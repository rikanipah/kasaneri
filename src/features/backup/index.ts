import { t } from '../../core/i18n';
import { preferenceHint } from '../../ui/preference-hint';
import { errorText } from '../../core/errors';
import { renderArchives } from './archives';

/**
 * 整库备份与恢复，以及复习区和体系区的导入导出。
 */
export const manifest = {
  id: 'backup',
  title: '备份与导入',
  publicExports: ['manifest', 'BackupHelpers', 'renderBackup'],
  provides: ['BackupTab'],
  consumes: [],
  emits: [],
  listens: [],
} as const;

export type BackupHelpers = {
  transferPanels?: { review: HTMLElement; markdown: HTMLElement };
  beforeSnapshotExport: () => Promise<void>;
  hint: (text: string) => void;
  section?: (title: string) => HTMLElement;
};

export function renderBackup(host: HTMLElement, helpers: BackupHelpers): void {
  const { hint } = helpers;
  const backupCard = helpers.section ? helpers.section(t('整库备份')) : host;
  const pathBox = document.createElement('div');
  pathBox.className = 'backup-path-card';
  const pathMeta = document.createElement('div');
  pathMeta.className = 'backup-path-meta';
  const pathTitle = document.createElement('span');
  pathTitle.className = 'backup-path-label';
  pathTitle.textContent = t('备份目录');
  const status = document.createElement('div');
  status.className = 'backup-path-value';
  pathMeta.append(pathTitle, status);
  const pathActions = document.createElement('div');
  pathActions.className = 'backup-path-actions';
  pathBox.append(pathMeta, pathActions);

  const dataRow = document.createElement('div');
  dataRow.className = 'backup-action-bar';
  const dataNote = preferenceHint('');
  dataNote.className = 'backup-status-banner';
  dataNote.setAttribute('role', 'status');
  dataNote.hidden = true;
  backupCard.append(pathBox, dataRow, dataNote);

  const setNote = (text: string, isError = false) => {
    dataNote.textContent = text;
    dataNote.hidden = !text;
    dataNote.classList.toggle('is-error', isError);
  };

  const controls: HTMLButtonElement[] = [];
  const button = (parent: HTMLElement, label: string, run: () => Promise<void>, cls = '') => {
    const control = document.createElement('button');
    control.type = 'button';
    control.textContent = label;
    if (cls) control.className = cls;
    control.onclick = async () => {
      if (control.disabled) return;
      for (const item of controls) item.disabled = true;
      setNote('');
      try {
        await run();
      } catch (error) {
        setNote(errorText(error), true);
      } finally {
        for (const item of controls) item.disabled = false;
      }
    };
    controls.push(control);
    parent.append(control);
    return control;
  };
  type State = Awaited<ReturnType<typeof window.reading.backupStatus>>;
  function render(state: State) {
    status.textContent = state.config.folder || t('首次备份时选择文件夹。');
    status.title = state.config.folder || '';
    status.classList.toggle('is-empty', !state.config.folder);
    open.hidden = !state.config.folder;
  }
  button(pathActions, t('选择备份文件夹'), async () => render(await window.reading.backupChooseFolder()));
  const open = button(pathActions, t('打开备份文件夹'), async () => {
    const { config } = await window.reading.backupStatus();
    if (config.folder) await window.reading.request('openPath', { path: config.folder });
  });
  open.hidden = true;

  button(
    dataRow,
    t('备份'),
    async () => {
      await helpers.beforeSnapshotExport();
      const id = crypto.randomUUID();
      let pending = true;
      let copying = false;
      cancel.hidden = false;
      cancel.disabled = true;
      setNote(t('正在备份…'));
      const unsubscribe = window.reading.onBackupPhase((task, phase) => {
        if (!pending || task !== id) return;
        copying = phase === 'copy';
        cancel.disabled = !copying;
        if (copying) setNote(t('正在复制。取消将停止本次备份并清理临时文件，已有备份不受影响。'));
        else if (phase === 'pack') setNote(t('正在打包并校验，需等待打包完成，暂时无法取消。'));
        else setNote(t('正在写入最终备份文件，无法取消。'));
      });
      cancel.onclick = async () => {
        if (!pending || cancel.disabled) return;
        cancel.disabled = true;
        try {
          const accepted = await window.reading.backupCancel(id);
          if (!pending || !copying) return;
          if (accepted) setNote(t('正在取消，等待临时文件清理完成…'));
          else cancel.disabled = false;
        } catch (error) {
          if (!pending || !copying) return;
          cancel.disabled = false;
          setNote(errorText(error), true);
        }
      };
      try {
        const state = await window.reading.backupNow(id);
        render(state);
        setNote(state.result.cancelled ? t('已取消') : t('已备份到：{0}', state.result.path));
      } finally {
        pending = false;
        cancel.hidden = true;
        cancel.disabled = true;
        cancel.onclick = null;
        unsubscribe();
      }
    },
    'backup-btn-primary',
  );
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = t('取消备份');
  cancel.hidden = true;
  dataRow.append(cancel);
  async function restore(legacy: boolean) {
    const result = await window.reading.librariesImportNew(undefined, legacy);
    if (!result.ok || !result.created) {
      setNote(t('已取消'));
      return;
    }
    setNote(t('已恢复为独立资料库「{0}」。', result.created.displayName || result.created.name));
  }
  button(dataRow, t('导入备份包…'), () => restore(false));
  button(dataRow, t('导入旧快照文件夹…'), () => restore(true));
  hint(t('迁移或恢复整库请使用备份包。请勿直接复制或覆盖资料库目录。'));
  hint(t('备份包含资料库、附件和保留的历史版本。备份后本库同步保持暂停。导入时新建独立资料库，原库不变。'));
  void window.reading
    .backupStatus()
    .then(render)
    .catch(error => {
      setNote(errorText(error), true);
    });
  if (helpers.transferPanels) {
    renderArchives(helpers.section?.(t('存档')) ?? host, helpers.beforeSnapshotExport, preferenceHint);
    renderTransfers(helpers.transferPanels.review, 'anki', helpers.beforeSnapshotExport);
    renderTransfers(helpers.transferPanels.markdown, 'markdown', helpers.beforeSnapshotExport);
  }
}

function renderTransfers(host: HTMLElement, format: 'anki' | 'markdown', save: () => Promise<void>) {
  const anki = format === 'anki';
  const header = (name: string) => {
    const title = document.createElement('h4');
    title.className = 'preference-group-title';
    title.textContent = name;
    host.append(title);
  };
  header(anki ? t('导入 Anki') : t('导入 Markdown'));
  host.append(
    preferenceHint(
      anki
        ? t('每次导入都新建一批检测卡，保留原牌组层级和卡片标题。')
        : t('每次导入都新建一批体系文件夹和提取卡，同名卡片保留原名。'),
    ),
  );
  const importStatus = preferenceHint('');
  importStatus.setAttribute('role', 'status');
  const importActions = document.createElement('div');
  importActions.className = 'preference-optimize';

  const ankiPkgBtn = document.createElement('button');
  ankiPkgBtn.type = 'button';
  ankiPkgBtn.textContent = t('导入 Anki 文件（.apkg / .colpkg）…');
  const ankiDirBtn = document.createElement('button');
  ankiDirBtn.type = 'button';
  ankiDirBtn.textContent = t('导入 Anki 配置目录…');
  const mdDirBtn = document.createElement('button');
  mdDirBtn.type = 'button';
  mdDirBtn.textContent = t('导入 Markdown 文件夹到体系区…');

  const supplement = document.createElement('button');
  supplement.type = 'button';
  supplement.textContent = t('导入或补导 Anki…');
  const allImportButtons = anki ? [ankiPkgBtn, ankiDirBtn, supplement] : [mdDirBtn];
  type ImportAction = 'importAnkiBundle' | 'importAnkiPackage' | 'importAnkiDirectory' | 'importMarkdownSystem';
  const cancelImport = document.createElement('button');
  cancelImport.type = 'button';
  cancelImport.textContent = t('取消导入');
  cancelImport.hidden = true;
  const runImport = async (action: ImportAction) => {
    if (allImportButtons.some(btn => btn.disabled)) return;
    for (const btn of allImportButtons) btn.disabled = true;
    importStatus.textContent = anki
      ? t('正在导入。取消将回滚本批卡片、牌组、附件及复习记录，原文件不变。')
      : t('正在导入。取消将回滚本批卡片、文件夹和新复制的附件，原文件不变。');
    const taskId = crypto.randomUUID();
    let pending = true;
    cancelImport.hidden = false;
    cancelImport.disabled = false;
    let committing = false;
    const unsubscribe = window.reading.onImportCommit(id => {
      if (!pending || id !== taskId) return;
      committing = true;
      cancelImport.disabled = true;
      importStatus.textContent = t('正在提交本批导入，无法取消。');
    });
    cancelImport.onclick = async () => {
      if (!pending || cancelImport.disabled) return;
      cancelImport.disabled = true;
      try {
        const accepted = await window.reading.cancelFileImport(taskId);
        if (pending)
          importStatus.textContent = accepted ? t('正在取消，等待本批导入回滚…') : t('正在提交本批导入，无法取消。');
      } catch (error) {
        if (pending && !committing) {
          cancelImport.disabled = false;
          importStatus.textContent = errorText(error);
        }
      }
    };
    try {
      const res = await window.reading.request(action, { taskId });
      if (!res || 'cancelled' in res) {
        importStatus.textContent = t('已取消');
        return;
      }
      if ('decks' in res) {
        const missing = res.missingMedia.length ? t('（缺失媒体 {0} 个）', res.missingMedia.length) : '';
        importStatus.textContent = t(
          'Anki 导入完成：新增 {0} 张检测卡、{1} 个复习牌组、{2} 条复习记录、{3} 个附件{4}',
          res.cards,
          res.decks,
          res.history,
          res.media,
          missing,
        );
        return;
      }
      const missing = res.missingMedia.length ? t('（未找到本地附件 {0} 个）', res.missingMedia.length) : '';
      importStatus.textContent = t(
        'Markdown 导入完成：新增 {0} 张提取卡、{1} 个体系文件夹、{2} 个附件{3}',
        res.cards,
        res.folders,
        res.media,
        missing,
      );
    } catch (reason) {
      importStatus.textContent = t('导入失败：{0}', errorText(reason));
    } finally {
      for (const btn of allImportButtons) btn.disabled = false;
      pending = false;
      cancelImport.hidden = true;
      cancelImport.onclick = null;
      unsubscribe();
    }
  };
  supplement.onclick = () => void runImport('importAnkiBundle');
  ankiPkgBtn.onclick = () => void runImport('importAnkiPackage');
  ankiDirBtn.onclick = () => void runImport('importAnkiDirectory');
  mdDirBtn.onclick = () => void runImport('importMarkdownSystem');
  importActions.append(...allImportButtons, cancelImport);
  host.append(importActions, importStatus);
  header(anki ? t('导出 Anki 集合包（.colpkg）') : t('导出 Markdown 文件夹'));
  host.append(
    preferenceHint(
      anki
        ? t(
            '导出复习牌组中的检测卡。在 Anki 中恢复会替换目标集合。仅保留兼容的复习数据，取消勾选后按新卡导出。待办算法和记录请用整库备份保存。',
          )
        : t('按体系树导出文件夹、正文和附件，不包含学习记录。'),
    ),
  );
  function option(text: string) {
    const label = document.createElement('label');
    label.className = 'setting-row';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = true;
    label.append(text, input);
    if (anki) host.append(label);
    return input;
  }
  const memory = option(t('保留记忆数据'));
  const media = option(t('包含媒体'));
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'data-export';
  button.textContent = anki ? t('导出 Anki 集合包…') : t('导出 Markdown 文件夹…');
  const status = preferenceHint('');
  status.setAttribute('role', 'status');
  host.append(button, status);
  allImportButtons.push(button);
  button.onclick = async () => {
    const options = { format, memory: memory.checked, media: media.checked };
    for (const control of [...allImportButtons, memory, media]) control.disabled = true;
    status.textContent = t('正在导出…');
    try {
      await save();
      if (!host.isConnected) return;
      const result = await window.reading.request<{ path: string; cards: number; media: number } | null>(
        'exportStudyFiles',
        options,
      );
      status.textContent = result
        ? t('已导出 {0} 张卡片、{1} 个附件至 {2}', result.cards, result.media, result.path)
        : t('已取消');
    } catch (error) {
      status.textContent = errorText(error);
    } finally {
      for (const control of [...allImportButtons, memory, media]) control.disabled = false;
    }
  };
}
