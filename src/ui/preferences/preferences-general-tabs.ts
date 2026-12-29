/** 设置窗口的快捷键与常规页签构建。 */
import { getLocale, parseLocale, t } from '../../core/i18n';
import {
  COMMANDS,
  DEFAULT_SHORTCUTS,
  shortcutFromEvent,
  type Shortcuts,
  type StudySettings,
} from '../../core/settings';
import { renderRailSettings } from '../rail-order';
import { preferenceHint } from './preference-kit';

type FieldFn = (
  label: string,
  key: keyof StudySettings,
  type: 'number' | 'select' | 'checkbox' | 'text',
  options?: Array<[string, string]>,
  limits?: [number, number, number],
) => void;

export function renderShortcutsTab(body: HTMLElement, shortcuts: () => Shortcuts, commit: () => Promise<void>): void {
  body.append(preferenceHint(t('点击输入框后按下组合键。复习评价键只在对应卡片中生效，文字编辑时保留正常输入。')));
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.textContent = t('恢复默认');
  reset.onclick = async () => {
    Object.assign(shortcuts(), DEFAULT_SHORTCUTS);
    for (const command of COMMANDS) {
      const input = body.querySelector<HTMLInputElement>(`input[data-command="${command.id}"]`);
      if (input) input.value = DEFAULT_SHORTCUTS[command.id];
    }
    await commit();
  };
  body.append(reset);
  for (const command of COMMANDS) {
    const row = document.createElement('label');
    row.className = 'shortcut-row';
    const name = document.createElement('span');
    name.textContent = t(command.name);
    const input = document.createElement('input');
    input.readOnly = true;
    input.value = shortcuts()[command.id];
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
        shortcuts()[command.id] = '';
        return;
      }
      const value = shortcutFromEvent(event);
      if (value) {
        input.value = value;
        shortcuts()[command.id] = value;
      }
    };
    input.onblur = () => void commit();
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = t('清除');
    clear.onclick = event => {
      event.preventDefault();
      input.value = '';
      shortcuts()[command.id] = '';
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

  section(t('媒体'));
  field(t('音频自动播放'), 'audioAutoplay', 'checkbox');
  hint(t('打开后，正文/卡片里的音频与视频会一出现就自动播放；关闭时需手动点播放。'));

  section(t('删除'));
  field(t('删除前弹确认框'), 'confirmDelete', 'checkbox');
  field(t('取消分类前确认'), 'confirmZoneDelete', 'checkbox');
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
