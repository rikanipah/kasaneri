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

type AnkiImportResult = {
  cards: number;
  skippedCards: number;
  decks: number;
  history: number;
  media: number;
  missingMedia: string[];
};

type MarkdownImportResult = {
  folders: number;
  cards: number;
  skippedCards: number;
  media: number;
  missingMedia: string[];
};

export function renderBackup(host: HTMLElement, helpers: BackupHelpers): void {
  const { hint } = helpers;
  const backupCard = helpers.section ? helpers.section(t('整库备份')) : host;
  const dataRow = document.createElement('div');
  dataRow.className = 'preference-optimize';
  const dataNote = preferenceHint('');
  const status = preferenceHint('');
  dataNote.setAttribute('role', 'status');
  backupCard.append(status, dataRow, dataNote);
  const controls: HTMLButtonElement[] = [];
  const button = (label: string, run: () => Promise<void>) => {
    const control = document.createElement('button');
    control.type = 'button';
    control.textContent = label;
    control.onclick = async () => {
      for (const item of controls) item.disabled = true;
      dataNote.textContent = '';
      try {
        await run();
      } catch (error) {
        dataNote.textContent = errorText(error);
      } finally {
        for (const item of controls) item.disabled = false;
      }
    };
    controls.push(control);
    dataRow.append(control);
    return control;
  };
  type State = Awaited<ReturnType<typeof window.reading.backupStatus>>;
  function render(state: State) {
    status.textContent = state.config.folder ? t('备份目录：{0}', state.config.folder) : t('首次备份时选择文件夹。');
    open.hidden = !state.config.folder;
  }
  button(t('备份'), async () => {
    await helpers.beforeSnapshotExport();
    dataNote.textContent = t('正在备份…');
    const state = await window.reading.backupNow();
    render(state);
    dataNote.textContent = state.result.cancelled ? t('已取消') : t('已备份到：{0}', state.result.path);
  });
  button(t('选择备份文件夹'), async () => render(await window.reading.backupChooseFolder()));
  const open = button(t('打开备份文件夹'), async () => {
    const { config } = await window.reading.backupStatus();
    if (config.folder) await window.reading.request('openPath', { path: config.folder });
  });
  open.hidden = true;
  async function restore(legacy: boolean) {
    const result = await window.reading.librariesImportNew(undefined, legacy);
    if (!result.ok || !result.created) {
      dataNote.textContent = t('已取消');
      return;
    }
    dataNote.textContent = t('已恢复为独立资料库「{0}」。', result.created.name);
  }
  button(t('导入备份包…'), () => restore(false));
  button(t('导入旧快照文件夹…'), () => restore(true));
  hint(t('迁移或恢复整库请使用备份包。请勿直接复制或覆盖资料库目录。'));
  hint(t('备份包含资料库、附件和保留的历史版本。备份后本库同步保持暂停。导入时新建独立资料库，原库不变。'));
  void window.reading
    .backupStatus()
    .then(render)
    .catch(error => {
      status.textContent = errorText(error);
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
        ? t('导入到复习区，保留牌组层级，重复的卡片自动跳过。')
        : t('文件夹对应体系文件夹，Markdown 文件作为提取卡导入体系树，重复的文件自动跳过。'),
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
  const runImport = async (busyText: string, task: () => Promise<void>) => {
    for (const btn of allImportButtons) btn.disabled = true;
    importStatus.textContent = busyText;
    try {
      await task();
    } catch (reason) {
      importStatus.textContent = t('导入失败：{0}', errorText(reason));
    } finally {
      for (const btn of allImportButtons) btn.disabled = false;
    }
  };

  const formatAnki = (res: AnkiImportResult | null) => {
    if (!res) {
      importStatus.textContent = '';
      return;
    }
    const missing = res.missingMedia.length ? t('（缺失媒体 {0} 个）', res.missingMedia.length) : '';
    importStatus.textContent = t(
      'Anki 导入完成：新增 {0} 张检测卡、跳过 {1} 张重复、新建 {2} 个复习牌组、{3} 条复习记录、{4} 个附件{5}',
      res.cards,
      res.skippedCards,
      res.decks,
      res.history,
      res.media,
      missing,
    );
  };

  supplement.onclick = () =>
    void runImport(t('正在导入 Anki 数据到复习区…'), async () => {
      const result = await window.reading.request<{ cards: number; missingMedia: string[] } | null>('importAnkiBundle');
      importStatus.textContent = result
        ? t('已核对 {0} 张 Anki 卡，仍缺 {1} 个附件。', result.cards, result.missingMedia.length)
        : '';
    });
  ankiPkgBtn.onclick = () =>
    void runImport(t('正在导入 Anki 数据到复习区…'), async () => {
      formatAnki(await window.reading.request<AnkiImportResult | null>('importAnkiPackage'));
    });
  ankiDirBtn.onclick = () =>
    void runImport(t('正在导入 Anki 数据到复习区…'), async () => {
      formatAnki(await window.reading.request<AnkiImportResult | null>('importAnkiDirectory'));
    });
  mdDirBtn.onclick = () =>
    void runImport(t('正在导入 Markdown 文件夹到体系区…'), async () => {
      const res = await window.reading.request<MarkdownImportResult | null>('importMarkdownSystem');
      if (!res) {
        importStatus.textContent = '';
        return;
      }
      const missing = res.missingMedia.length ? t('（未找到本地附件 {0} 个）', res.missingMedia.length) : '';
      importStatus.textContent = t(
        'Markdown 导入完成：新增 {0} 张提取卡、跳过 {1} 张重复、新建 {2} 个体系文件夹、{3} 个附件{4}',
        res.cards,
        res.skippedCards,
        res.folders,
        res.media,
        missing,
      );
    });

  importActions.append(...allImportButtons);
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
