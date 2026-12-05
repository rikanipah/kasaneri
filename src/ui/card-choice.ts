import { t } from '../core/i18n';
import type { Material } from '../core/model';

export type CardChoiceKind = 'topic' | 'extract' | 'cloze' | 'related' | 'prerequisite';

export type CardChoiceRow = {
  button: HTMLButtonElement;
  setKind: (kind: CardChoiceKind) => void;
  setLabel: (label: string) => void;
};

export function cardChoiceRow(kind: CardChoiceKind, label: string): CardChoiceRow {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'card-choice';
  const swatch = document.createElement('span');
  swatch.className = 'card-choice-kind';
  swatch.dataset.kind = kind;
  swatch.setAttribute('aria-hidden', 'true');
  const text = document.createElement('span');
  text.className = 'card-choice-label';
  text.textContent = label;
  button.append(swatch, text);
  return {
    button,
    setKind: value => { swatch.dataset.kind = value; },
    setLabel: value => { text.textContent = value; },
  };
}

export function cardChoiceKind(node: Pick<Material, 'kind'>, directed = false): CardChoiceKind {
  if (directed) return 'related';
  if (node.kind === 'material') return 'extract';
  return node.kind === 'cloze' ? 'cloze' : 'topic';
}

export function cardChoiceLabel(node: Pick<Material, 'kind' | 'title'>): string {
  return (node.kind === 'cloze' ? t('检测卡 · ') : node.kind === 'material' ? t('提取 · ') : t('主题 · ')) + node.title;
}
