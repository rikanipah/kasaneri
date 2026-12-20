/** 设置窗口的快捷键、常规与文件管理页签构建。 */
import { getLocale, parseLocale, t } from '../../core/i18n';
import { COMMANDS, shortcutFromEvent, type Shortcuts, type StudySettings } from '../../core/settings';
import { renderRailSettings } from '../rail-order';
import { preferenceHint } from './preference-kit';

type FieldFn = (
  label: string,
  key: keyof StudySettings,
  type: 'number' | 'select' | 'checkbox' | 'text',
  options?: Array<[string, string]>,
  limits?: [number, number, number],
) => void;

export function renderShortcutsTab(body: HTMLElement, shortcuts: Shortcuts, commit: () => Promise<void>): void {
  body.append(preferenceHint(t('点击输入框后按下组合键。复习评价键只在对应卡片中生效，文字编辑时保留正常输入。')));
  for (const command of COMMANDS) {
    const row = document.createElement('label');
    row.className = 'shortcut-row';
    const name = document.createElement('span');
    name.textContent = t(command.name);
    const input = document.createElement('input');
    input.readOnly = true;
    input.value = shortcuts[command.id];
    input.placeholder = t('未绑定');
    input.setAttribute('aria-label', t('{0}快捷键', t(command.name)));
    input.dataset.command = command.id;
    input.onkeydown = event => {
      if (event.key === 'Tab') return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        input.blur();
        return;
      }
      if ((event.key === 'Backspace' || event.key === 'Delete') && !event.ctrlKey && !event.altKey && !event.metaKey) {
        input.value = '';
        shortcuts[command.id] = '';
        return;
      }
      const value = shortcutFromEvent(event);
      if (value) {
        input.value = value;
        shortcuts[command.id] = value;
      }
    };
    input.onblur = () => void commit();
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = t('清除');
    clear.onclick = event => {
      event.preventDefault();
      input.value = '';
      shortcuts[command.id] = '';
      void commit();
    };
    row.append(name, input, clear);
    body.append(row);
  }
}

export function renderGeneralTab(ctx: {
  section: (title: string) => HTMLElement;
  hint: (text: string) => void;
  field: FieldFn;
  openAttachmentManager: () => Promise<void>;
}): void {
  const { section, hint, field, openAttachmentManager } = ctx;
  const languageSection = section(t('语言'));
  const languageRow = document.createElement('label');
  languageRow.className = 'setting-row';
  const languageLabel = document.createElement('span');
  languageLabel.textContent = t('界面语言');
  const languageSelect = document.createElement('select');
  languageSelect.id = 'interface-language';
  languageSelect.add(new Option(t('简体中文'), 'zh-CN'));
  languageSelect.add(new Option('English', 'en'));
  languageSelect.value = getLocale();
  const languageNote = preferenceHint('');
  languageNote.setAttribute('role', 'status');
  const updateLanguageNote = () => {
    languageNote.textContent =
      languageSelect.value === getLocale() ? '' : t('已保存。重新打开 Kasaneri 后应用新语言。');
  };
  languageSelect.disabled = true;
  void window.reading
    .getLanguage()
    .then(value => {
      languageSelect.value = value;
      updateLanguageNote();
    })
    .catch(reason => {
      languageNote.textContent = String(reason);
    })
    .finally(() => {
      languageSelect.disabled = false;
    });
  languageSelect.onchange = async () => {
    const locale = parseLocale(languageSelect.value);
    if (!locale) return;
    languageSelect.disabled = true;
    try {
      await window.reading.setLanguage(locale);
      updateLanguageNote();
    } catch (reason) {
      languageSelect.value = await window.reading.getLanguage().catch(() => getLocale());
      languageNote.textContent = String(reason);
    } finally {
      languageSelect.disabled = false;
    }
  };
  languageRow.append(languageLabel, languageSelect);
  languageSection.append(languageRow, languageNote);
  hint(t('语言偏好保存在本机，适用于所有窗口。'));

  section(t('目录'));
  field(t('默认文件夹名称'), 'defaultFolderName', 'text');
  hint(t('资料库没有任何文件夹时自动创建这个文件夹；旧库的「未归类」会改成这里的名字。也可以直接在待办树里 F2 改。'));

  section(t('媒体'));
  field(t('音频自动播放'), 'audioAutoplay', 'checkbox');
  hint(t('打开后，正文/卡片里的音频与视频会一出现就自动播放；关闭时需手动点播放。'));

  section(t('删除'));
  field(t('删除前弹确认框'), 'confirmDelete', 'checkbox');
  field(t('删除牌组或体系文件夹前弹确认框'), 'confirmZoneDelete', 'checkbox');
  hint(
    t(
      '默认关闭：点「删除卡片 / 删除文件夹」直接进垃圾桶。打开后每次删除都先问一次。两种方式都能用 Ctrl+Z 撤销，或到垃圾桶恢复。',
    ),
  );
  section(t('重置卡片待办数据'));
  field(t('重置单张卡片的待办数据前确认'), 'confirmTodoReset', 'checkbox');
  field(t('批量重置卡片待办数据前确认'), 'confirmBatchTodoReset', 'checkbox');
  const functions = section(t('功能栏'));
  renderRailSettings(functions);
  hint(
    t('待办区目录标题右侧的黄色、绿色、蓝色按钮分别筛选主题、提取和检测卡；复习树与体系树各自只显示检测卡或提取卡。'),
  );

  const dataGroup = section(t('附件管理'));
  const dataRow = document.createElement('div');
  dataRow.className = 'preference-optimize';

  const assetButton = document.createElement('button');
  assetButton.type = 'button';
  assetButton.textContent = t('附件管理…');
  assetButton.onclick = () => void openAttachmentManager();
  const assetOpen = document.createElement('button');
  assetOpen.type = 'button';
  assetOpen.textContent = t('打开附件目录');
  assetOpen.onclick = () =>
    void window.reading
      .request<{ dir: string }>('assetUsage')
      .then(usage => window.reading.request('openPath', { path: usage.dir }));
  dataRow.append(assetButton, assetOpen);
  dataGroup.append(dataRow);
}

export function renderFilesTab(container: () => HTMLElement, hint: (text: string) => void): void {
  hint(
    t(
      '用快捷键 Alt+A 新建主题、且没有选中卡片时，会直接创建在下面选定的「默认文件夹」里；选「跟随当前选中」则用待办树里选中的文件夹。',
    ),
  );
  const folders = folderOptions();
  const picker = (key: 'defaultTopicFolder' | 'diaryFolder', title: string, fallback: string, ariaLabel = title) => {
    const row = document.createElement('label');
    row.className = 'setting-row';
    const label = document.createElement('span');
    label.textContent = title;
    const select = document.createElement('select');
    select.setAttribute('aria-label', ariaLabel);
    select.add(new Option(fallback, ''));
    select.disabled = true;
    const error = preferenceHint('');
    error.setAttribute('role', 'alert');
    error.hidden = true;
    row.append(label, select);
    container().append(row, error);
    let previous = '';
    const showError = (reason: unknown) => {
      error.textContent = reason instanceof Error ? reason.message : String(reason);
      error.hidden = false;
    };
    void Promise.all([folders, window.reading.request<{ folderId?: string } | null>('settingGet', { key })])
      .then(([options, saved]) => {
        for (const { id, path } of options) select.add(new Option(path, id));
        if (saved?.folderId && options.some(option => option.id === saved.folderId)) previous = saved.folderId;
        select.value = previous;
        select.disabled = false;
      })
      .catch(showError);
    select.onchange = async () => {
      const folderId = select.value;
      select.disabled = true;
      error.hidden = true;
      try {
        const value = key === 'defaultTopicFolder' && !folderId ? null : { folderId };
        await window.reading.request('settingSet', { key, value });
        previous = folderId;
      } catch (reason) {
        select.value = previous;
        showError(reason);
      } finally {
        select.disabled = false;
      }
    };
  };
  picker('defaultTopicFolder', t('新建主题的默认文件夹'), t('跟随当前选中'), t('默认文件夹'));
  hint(t('点击功能栏的「日记」，在所选文件夹打开或新建以本地日期命名的主题卡。更换文件夹不会移动已有日记。'));
  picker('diaryFolder', t('日记文件夹'), t('默认（根目录下的「日记」）'));
  hint(
    t(
      '「移至…」：右键任意卡片/文件夹 →「移至…」，输入或用 ↑↓ 选父级目录（输入框里可用 / 逐级定位，例如 Anime/1），回车即移动，之后待办树会自动展开并选中这张卡片。',
    ),
  );
}

async function folderOptions() {
  type Folder = { id: string; title: string; parentId: string | null };
  const raw = await window.reading.request<Folder[]>('folders');
  const byId = new Map(raw.map(folder => [folder.id, folder]));
  const options = raw.map(folder => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let cursor: Folder | undefined = folder;
    while (cursor && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      parts.unshift(cursor.title);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
    }
    return { id: folder.id, path: parts.join('/') };
  });
  return options.sort((a, b) => a.path.localeCompare(b.path));
}
