/** 待办文件夹的阈值和处理方式可分别跟随上级，空白表示继承。 */
import { t } from '../../core/i18n';
import type { LaterRule } from '../../core/settings';
import type { PreferencesTabHost } from './preferences-review-tab';

export function renderFolderLater(
  host: PreferencesTabHost,
  section: (name: string) => HTMLElement,
  hint: (text: string) => void,
) {
  const node = host.node;
  if (!node || node.kind !== 'folder') return;
  const panel = section(t('待办设置 · {0}', node.title));
  const rule = host.draftSettings.laterFolders[node.id] ?? {};
  function field(title: string, input: HTMLInputElement | HTMLSelectElement) {
    const label = document.createElement('label');
    label.className = 'setting-row';
    const name = document.createElement('span');
    name.textContent = title;
    input.setAttribute('aria-label', title);
    label.append(name, input);
    panel.append(label);
  }
  const count = document.createElement('input');
  count.type = 'number';
  count.min = '0';
  count.max = '1000000';
  count.placeholder = t('继承上级');
  count.value = String(rule.threshold ?? '');
  count.dataset.folderLater = 'threshold';
  field(t('稍后累计阈值'), count);
  const action = document.createElement('select');
  action.dataset.folderLater = 'action';
  action.add(new Option(t('继承上级'), ''));
  action.add(new Option(t('标注并进入留存判断'), 'hold'));
  action.add(new Option(t('只标注'), 'tag'));
  action.value = rule.action ?? '';
  field(t('达到稍后阈值时'), action);
  hint(t('阈值留空或选择继承上级时，依次使用上级文件夹和全局默认设置。0 表示关闭。'));
  const save = async () => {
    if (!count.reportValidity()) return;
    const next: Partial<LaterRule> = {};
    if (count.value !== '') next.threshold = count.valueAsNumber;
    if (action.value === 'hold' || action.value === 'tag') next.action = action.value;
    const rules = { ...host.draftSettings.laterFolders };
    if (Object.keys(next).length) rules[node.id] = next;
    else delete rules[node.id];
    host.draftSettings.laterFolders = rules;
    await host.commit();
  };
  count.onchange = action.onchange = () => void save();
}
