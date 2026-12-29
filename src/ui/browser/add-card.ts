import { createFieldPins } from './create-pins';
import { t } from '../../core/i18n';
import { DEFAULT_REVIEW_DECK_ID } from '../../core/model';
import { splitTags, tagLabel } from '../../core/tags';
import { folderPaths, type FolderNode } from '../trees';

/** 添加卡片窗口需要的外部能力；由 app.ts 注入，便于这一屏单独维护。 */
export type AddCardDeps = {
  reviewDeckId: string | null;
  request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  message: (text: string) => void;
  close: () => void;
};

export async function mountAddCardWindow(deps: AddCardDeps): Promise<void> {
  document.body.classList.add('solo-add');
  const workspace = document.getElementById('workspace') as HTMLElement;
  workspace.replaceChildren();
  let folders = folderPaths(await deps.request<FolderNode[]>('zoneContainers', { zone: 'review' }));
  const form = document.createElement('form');
  form.id = 'add-card-form';
  form.autocomplete = 'off';

  const kindSelect = document.createElement('select');
  kindSelect.name = 'kind';
  for (const [value, label] of [
    ['cloze', t('检测卡')],
    ['material', t('提取（问答卡）')],
    ['topic', t('主题')],
  ] as const) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    kindSelect.append(option);
  }
  const kindSearch = document.createElement('input');
  kindSearch.type = 'text';
  kindSearch.placeholder = t('输入 / 搜索类型');
  kindSearch.hidden = true;
  const kindBox = document.createElement('div');
  kindBox.className = 'add-kind';
  kindBox.append(kindSelect, kindSearch);
  const folderSelect = document.createElement('select');
  folderSelect.name = 'folder';
  const renderFolders = (preferred: string | null) => {
    folderSelect.replaceChildren(...folders.map(folder => new Option(folder.path, folder.id)));
    folderSelect.value =
      [preferred, DEFAULT_REVIEW_DECK_ID].find(id => folders.some(folder => folder.id === id)) ?? folders[0]?.id ?? '';
  };
  renderFolders(deps.reviewDeckId);
  const column = (label: string, control: HTMLElement) => {
    const wrapper = document.createElement('label');
    wrapper.className = 'add-column';
    const span = document.createElement('span');
    span.textContent = label;
    wrapper.append(span, control);
    return wrapper;
  };
  const top = document.createElement('div');
  top.className = 'add-top';
  top.append(column(t('模板'), kindBox), column(t('牌组'), folderSelect));

  const section = (id: string, label: string, control: HTMLElement) => {
    const details = document.createElement('details');
    details.className = 'browser-editor-section';
    details.id = id;
    details.open = true;
    const summary = document.createElement('summary');
    summary.textContent = label;
    summary.id = id + '-label';
    control.setAttribute('aria-labelledby', summary.id);
    details.append(summary, control);
    return details;
  };
  const titleInput = document.createElement('textarea');
  titleInput.rows = 1;
  titleInput.id = 'add-title';
  titleInput.placeholder = t('留空则按正文自动生成');
  const contentInput = document.createElement('textarea');
  contentInput.id = 'add-content';
  contentInput.placeholder = t('Markdown，检测卡用 [...] 挖空');
  const answerInput = document.createElement('textarea');
  answerInput.id = 'add-answer';
  answerInput.placeholder = t('检测卡必填，留空不进复习队列');
  const titleSection = section('add-title-section', t('标题'), titleInput);
  const frontSection = section('add-front', t('正面'), contentInput);
  const backSection = section('add-back', t('背面'), answerInput);
  const fitTitle = () => {
    titleInput.style.height = 'auto';
    titleInput.style.height = Math.max(32, titleInput.scrollHeight) + 'px';
  };
  titleInput.addEventListener('input', fitTitle);

  const tags: string[] = [];
  const chips = document.createElement('div');
  chips.className = 'add-tag-chips';
  const tagInput = document.createElement('input');
  tagInput.type = 'text';
  tagInput.id = 'add-tag-input';
  tagInput.setAttribute('aria-label', t('标签'));
  tagInput.placeholder = t('输入标签后回车');
  const tagsBox = document.createElement('div');
  tagsBox.className = 'add-tags';
  tagsBox.append(chips, tagInput);
  const tagsSection = section('add-tags-section', t('标签'), tagsBox);
  const pins = createFieldPins(form, deps.message);
  pins.bind('title', titleSection, titleInput);
  pins.bind('content', frontSection, contentInput);
  pins.bind('answer', backSection, answerInput);
  const renderTags = () => {
    chips.replaceChildren();
    for (const tag of tags) {
      const chip = document.createElement('span');
      chip.className = 'add-tag';
      chip.append(document.createTextNode(tagLabel(tag)));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.onclick = () => {
        const at = tags.indexOf(tag);
        if (at >= 0) tags.splice(at, 1);
        renderTags();
        tagsChanged();
      };
      chip.append(remove);
      chips.append(chip);
    }
  };
  const tagsChanged = pins.bind(
    'tags',
    tagsSection,
    tagInput,
    () => [...tags, tagInput.value].filter(Boolean).join(' '),
    value => {
      tags.splice(0, tags.length, ...splitTags(value));
      tagInput.value = '';
      renderTags();
    },
  );
  const commitTag = (value: string) => {
    let added = false;
    for (const tag of splitTags(value)) {
      if (tags.includes(tag)) continue;
      tags.push(tag);
      added = true;
    }
    tagInput.value = '';
    if (added) renderTags();
    tagsChanged();
  };
  tagInput.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
      event.preventDefault();
      commitTag(tagInput.value);
      return;
    }
    if (event.key === 'Backspace' && !tagInput.value && tags.length) {
      tags.pop();
      tagsChanged();
      renderTags();
    }
  });

  const bindShortcuts = (area: HTMLTextAreaElement) => {
    area.addEventListener('keydown', event => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key !== 'b' && key !== 'i' && key !== 'u') return;
      event.preventDefault();
      const wrap = key === 'b' ? '**' : key === 'i' ? '*' : '<u>';
      const closing = key === 'u' ? '</u>' : wrap;
      const start = area.selectionStart;
      const end = area.selectionEnd;
      const selected = area.value.slice(start, end) || t('文字');
      area.setRangeText(wrap + selected + closing, start, end, 'select');
      area.dispatchEvent(new Event('input', { bubbles: true }));
      if (area === titleInput) fitTitle();
    });
  };
  for (const area of [titleInput, contentInput, answerInput]) bindShortcuts(area);

  const submit = document.createElement('button');
  submit.type = 'submit';
  submit.className = 'primary';
  submit.textContent = t('添加');
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = t('取消');
  cancel.onclick = () => deps.close();
  const footer = document.createElement('div');
  footer.className = 'add-actions';
  footer.append(submit, cancel);

  const bottom = document.createElement('div');
  bottom.className = 'add-bottom';
  bottom.append(tagsSection, footer);
  form.append(top, titleSection, frontSection, backSection, bottom);
  workspace.append(form);

  const syncKind = () => {
    const cloze = kindSelect.value === 'cloze';
    backSection.hidden = !cloze;
    form.classList.toggle('no-back', !cloze);
  };
  kindSelect.onchange = syncKind;
  syncKind();
  fitTitle();
  if (!folders.length) {
    deps.message(t('还没有文件夹：请回主窗口右键目录空白处新建文件夹，再回来添加卡片。'));
    submit.disabled = true;
  }
  window.reading.onStudyChanged((_settings, _relations, zonesChanged) => {
    if (!zonesChanged) return;
    void deps.enqueue(async () => {
      folders = folderPaths(await deps.request<FolderNode[]>('zoneContainers', { zone: 'review' }));
      renderFolders(folderSelect.value);
      submit.disabled = !folders.length;
    });
  });

  const allKinds = [...kindSelect.options].map(option => ({ value: option.value, label: option.textContent || '' }));
  const applyKindFilter = (query: string) => {
    const text = query.trim().toLowerCase();
    for (const option of [...kindSelect.options]) {
      const match = allKinds.find(item => item.value === option.value);
      option.hidden = !!text && !!match && !match.label.toLowerCase().includes(text);
    }
    const first = [...kindSelect.options].find(option => !option.hidden);
    if (first) kindSelect.value = first.value;
  };
  kindSearch.addEventListener('input', () => {
    applyKindFilter(kindSearch.value);
    syncKind();
  });
  kindSearch.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      kindSearch.hidden = true;
      kindSearch.value = '';
      applyKindFilter('');
      kindSelect.focus();
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      kindSearch.hidden = true;
      kindSearch.value = '';
      applyKindFilter('');
    }
  });
  kindSelect.addEventListener('keydown', event => {
    if (event.key === '/') {
      event.preventDefault();
      kindSearch.hidden = false;
      kindSearch.focus();
    }
  });

  let busy = false;
  const add = async () => {
    if (busy || !folders.length) return;
    const kind = kindSelect.value as 'topic' | 'material' | 'cloze';
    const reviewDeckId = folderSelect.value || DEFAULT_REVIEW_DECK_ID;
    const content = contentInput.value;
    const answer = kind === 'cloze' ? answerInput.value : '';
    const title = titleInput.value.trim();
    commitTag(tagInput.value);
    busy = true;
    try {
      await deps.enqueue(async () => {
        const created = await deps.request<{ node?: { id?: string } }>('create', {
          parentId: 'folder:unfiled',
          kind,
          ...(kind === 'cloze' && reviewDeckId ? { reviewDeckId } : {}),
          ...(title ? { title } : {}),
          content,
          answer,
        });
        const id = created?.node?.id;
        if (id) {
          if (kind === 'cloze') {
            await deps.request('zoneMoveCards', { zone: 'review', cardIds: [id], containerId: reviewDeckId });
            await deps.request('setStudyEnabled', { id, enabled: true });
          }
          for (const tag of tags) await deps.request('addCardTag', { id, tag });
        }
        pins.reset();
        fitTitle();
        deps.message(t('已添加，可继续添加下一张。'));
        contentInput.focus({ preventScroll: true });
        workspace.scrollTop = 0;
      });
    } finally {
      busy = false;
    }
  };
  form.onsubmit = event => {
    event.preventDefault();
    void add();
  };
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
      event.preventDefault();
      deps.close();
      return;
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void add();
    }
  });
  contentInput.focus({ preventScroll: true });
  workspace.scrollTop = 0;
}
