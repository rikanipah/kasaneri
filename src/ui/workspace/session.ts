import type { StudyRequest } from '../../study/contracts';
/** 呈现复习和待办会话，提交评分并管理编辑和撤销。 */
import { t } from '../../core/i18n';
import { hasImageMask } from '../../core/image-occlusion';
import { cardPresentation } from '../primitives';
import { type Draft } from '../primitives';
import { renderStudyBar, type StudyAnswer } from '../primitives';
import { renderStudyToggles } from '../primitives';
import type { CommandId } from '../../core/settings';
import type { AgainChildCandidate, AgainChildSelection, StudySnapshot, TreeNode } from '../../core/model';

import { type CardFlags, type SessionDeps } from './session-deps';

export type { CardFlags, SessionDeps };

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export class StudySession {
  study: StudySnapshot | null = null;

  origin: string | null = null;
  answerShown = false;
  busy = false;
  editing = false;

  private againMenu: { choices: AgainChildCandidate[]; selected: Set<string> } | null = null;

  private readonly studyRequest: StudyRequest;
  private readonly deps: SessionDeps;
  constructor(deps: SessionDeps) {
    this.deps = deps;
    this.studyRequest = this.deps.services.request.bind(this.deps.services);
  }

  presentationFor(draft: Draft) {
    return cardPresentation(draft, {
      studyMode: this.study ? this.study.mode : null,
      studyItemId: this.study?.item?.id ?? null,
      editing: this.editing,
      answerShown: this.answerShown,
      hasImageMask: hasImageMask(draft.content),
    });
  }

  applyPresentation(): void {
    const draft = this.deps.views.current();
    const answer = element('workspace').querySelector<HTMLElement>('.card-pane.answer');
    if (answer && draft) {
      const { hideAnswer: hidden, coverMask } = this.presentationFor(draft);
      answer.classList.toggle('is-answer-hidden', hidden);
      const host = answer.querySelector<HTMLElement>('.card-editor');
      if (host) {
        host.inert = hidden;
        host.setAttribute('aria-hidden', String(hidden));
      }

      const card = answer.closest<HTMLElement>('.test-card');
      card?.classList.toggle('answer-collapsed', hidden);
      card?.classList.toggle('is-mask-covered', coverMask);
      this.deps.views.editors()?.answer?.setMediaVisible(!hidden);
    }
    this.deps.ui.onPresentationChange();
    renderStudyToggles(this.study, this.deps.ui.shortcutTitle, this.deps.state.opensReviewZone);
    this.renderControls();

    const hint = (elementId: string, label: string, commandId: CommandId) => {
      const target = document.getElementById(elementId);
      if (!target) return;
      target.setAttribute('title', this.deps.ui.shortcutTitle(label, commandId));
    };
    hint('open-browse', t('浏览卡片'), 'browse');
    hint('open-shortcuts', t('快捷键'), 'shortcuts');
    hint('open-settings', t('设置'), 'settings');
    hint('toggle-directory', t('待办树'), 'toggleDirectory');
    hint('study-undo', t('撤销上次'), 'undoReview');
    hint('study-pause', t('留存判定'), 'stopCard');
    hint('study-pause-review', t('待办暂停'), 'pauseReview');

    for (const id of ['study-pause-review']) {
      const target = document.getElementById(id) as HTMLButtonElement | null;
      if (target) target.hidden = this.study?.item?.kind !== 'fsrs';
    }

    const pause = document.getElementById('study-pause') as HTMLButtonElement | null;
    if (pause) pause.hidden = false;

    const menuKey = (id: string, commandId: CommandId) => {
      const target = document.getElementById(id) as HTMLButtonElement | null;
      if (!target) return;
      const key = this.deps.ui.shortcutKey(commandId);
      target.querySelector('.menu-shortcut')?.remove();
      if (!key) return;
      const tag = document.createElement('span');
      tag.className = 'menu-shortcut';
      tag.textContent = key;
      target.append(tag);
    };
    menuKey('study-pause', 'stopCard');
    menuKey('study-pause-review', 'pauseReview');
    menuKey('study-undo', 'undoReview');
    hint('study-edit', t('编辑'), 'editCard');
    hint(
      'study-bury',
      '搁置到下一个日切点，明天重新出现',
      this.study?.mode === 'reading' ? 'buryReadingCard' : 'buryCard',
    );
    this.deps.ui.applyCardBadge();
  }

  renderControls(): void {
    renderStudyBar(
      {
        study: this.study,
        current: this.deps.views.current()?.note ?? null,
        pinnedReturnCardId: this.deps.state.pinnedReturnCard(),
        answerShown: this.answerShown,
        busy: this.busy,
        editing: this.editing,
        canUndo: this.deps.services.canUndo(),
        highlights: this.deps.state.highlights(),
        systemZone: this.deps.state.systemZone,
      },
      {
        shortcutTitle: this.deps.ui.shortcutTitle,
        ratingAvailable: rating => this.ratingAvailable(rating),
        grade: answer => this.grade(answer),
        revealAnswer: () => this.revealAnswer(),
        returnToCard: id => void this.deps.services.enqueue(() => this.deps.services.open(id, undefined, true)),
        returnToPinnedCard: id =>
          void this.deps.services.enqueue(() => this.deps.services.open(id, undefined, false, 'center')),
        clearPinnedReturnCard: this.deps.state.clearPinnedReturnCard,
        refresh: () =>
          void this.deps.services.enqueue(async () => {
            await this.refreshSnapshot();
            await this.present();
          }),
        enroll: id => void this.enroll(id),
      },
    );
  }

  enroll(id: string): void {
    const snapshot = this.study,
      item = snapshot?.item;
    if (
      this.busy ||
      !snapshot ||
      item?.kind !== 'reading' ||
      !item.isTest ||
      item.id !== id ||
      this.deps.views.current()?.note.id !== id
    )
      return;
    const input = {
      id,
      sessionId: snapshot.sessionId,
      token: item.token,
      revision: item.revision,
      memoryMode: 'preserve',
      useDefaultDeck: true,
    } as const;
    this.busy = true;
    this.renderControls();
    void this.deps.services.enqueue(async () => {
      try {
        await this.deps.services.save();
        const { change, study, previousDeckId } = await this.studyRequest('enrollReadingCard', input);
        this.study = study;
        if (change)
          this.deps.services.recordUndo({
            run: async applied => {
              await this.deps.services.save();
              this.study = await this.studyRequest('undoReadingEnrollment', {
                change,
                previousDeckId,
                sessionId: this.study?.sessionId,
              });
              applied();
              if (this.study) await this.present();
              else {
                this.applyPresentation();
                await this.deps.services.refreshCounts();
              }
            },
          });
        await this.present();
      } finally {
        this.busy = false;
        this.renderControls();
      }
    });
  }

  revealAnswer(): void {
    const draft = this.deps.views.current();
    if (!this.study?.item || this.study.item.kind !== 'fsrs' || this.study.item.id !== draft?.note.id) return;
    this.answerShown = true;
    this.applyPresentation();
  }

  async present(): Promise<void> {
    if (!this.study) return;
    this.answerShown = false;
    this.editing = false;
    this.deps.ui.hideStudyMenu();
    if (this.study.item) await this.deps.services.open(this.study.item.id, undefined, true);
    else if (this.study.mode === 'reading') this.deps.views.emptyWorkspace(t('当前没有可处理的待办卡片。'));
    else
      this.deps.views.emptyWorkspace(
        this.study.folderId
          ? t('「{0}」当前没有到期检测卡。', this.study.folderTitle)
          : t('当前没有到期卡片。可以继续编辑材料，或等待下一次学习步骤。'),
      );

    if (this.study.item?.kind === 'reading') {
      const position = this.deps.readingAndMode.readingPosition(this.study.item.id);
      if (position) this.deps.ui.scrollEditorTo(position);
    }

    if (this.study.postponed)
      this.deps.services.message(t('待办积压超出上限，已自动延后 {0} 项低优先级材料。', this.study.postponed));
    this.applyPresentation();
    await this.deps.services.refreshCounts();
  }

  async start(mode: 'cards' | 'reading' = 'cards', folderId?: string): Promise<void> {
    await this.deps.services.save();
    const browser = this.deps.views.browser();
    if (mode === 'reading' && this.deps.readingAndMode.editorMode() === 'reading')
      this.deps.readingAndMode.setEditorMode('live');
    if (browser.visible) {
      await browser.flushEdit();
      browser.hide();
    }
    if (!this.study) this.origin = this.deps.views.current()?.note.id || null;
    this.study = await this.studyRequest('reviewStart', { mode, folderId });
    await this.present();
  }

  async refreshSnapshot(): Promise<StudySnapshot | null> {
    const next = this.study
      ? await this.studyRequest('reviewRefresh', { mode: this.study.mode })
      : await this.studyRequest('reviewRefresh');
    if (next) return (this.study = next);
    this.study = null;
    this.answerShown = false;
    this.editing = false;
    this.deps.ui.hideStudyMenu();
    this.applyPresentation();
    void this.deps.services.refreshCounts();
    return null;
  }

  async stop(): Promise<void> {
    await this.deps.services.save();
    if (this.study) await this.studyRequest('reviewStop', { mode: this.study.mode });
    this.study = null;
    this.answerShown = false;
    this.editing = false;
    this.deps.ui.hideStudyMenu();
    const target = this.origin || this.deps.views.current()?.note.id;
    this.origin = null;
    if (target && (await this.deps.services.request('get', { id: target })))
      await this.deps.services.open(target, undefined, true);
    else this.deps.views.emptyWorkspace(t('从待办树中选择卡片。'));
    this.applyPresentation();
    await this.deps.services.refreshCounts();
  }

  async toggle(mode: 'cards' | 'reading' = 'cards', folderId?: string): Promise<void> {
    if (this.study?.mode === mode) await this.stop();
    else await this.start(mode, folderId);
  }

  ratingAvailable(rating?: number): boolean {
    const settings = this.deps.state.settings();
    if (rating === 2) return settings.showHardRating;
    if (rating === 4) return settings.showEasyRating;
    return true;
  }

  closeAgainMenu(): void {
    document.getElementById('again-menu')?.remove();
    this.againMenu = null;
  }

  private openAgainMenu(choices: AgainChildCandidate[]): void {
    this.closeAgainMenu();
    const menu = document.createElement('div');
    menu.id = 'again-menu';
    menu.className = 'again-menu';
    menu.setAttribute('role', 'menu');
    const title = document.createElement('p');
    title.className = 'again-menu-title';
    title.textContent = t('选择要一起重来的子卡（再按一次 1 确认）');
    menu.append(title);
    for (const choice of choices) {
      const row = document.createElement('label');
      row.className = 'again-menu-row';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.value = choice.id;
      box.onchange = () => {
        if (!this.againMenu) return;
        if (box.checked) this.againMenu.selected.add(choice.id);
        else this.againMenu.selected.delete(choice.id);
      };
      const text = document.createElement('span');
      text.textContent = choice.title;
      row.append(box, text);
      menu.append(row);
    }
    const hint = document.createElement('p');
    hint.className = 'again-menu-hint';
    hint.textContent = t('不勾选 = 只重来当前卡；Esc 取消');
    menu.append(hint);
    document.body.append(menu);
    const anchor = element('study-buttons').getBoundingClientRect();
    menu.style.left =
      Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, anchor.left + anchor.width / 2 - menu.offsetWidth / 2)) +
      'px';
    menu.style.top = Math.max(8, anchor.top - menu.offsetHeight - 8) + 'px';
    this.againMenu = { choices, selected: new Set() };
  }

  private confirmAgainMenu(): void {
    const context = this.againMenu;
    if (!context) return;
    const selected = context.choices
      .filter(choice => context.selected.has(choice.id))
      .map(({ id, revision }) => ({ id, revision }));
    this.closeAgainMenu();
    this.grade({ rating: 1, againChildren: selected });
  }

  grade(input: StudyAnswer & { againChildren?: AgainChildSelection[] }): void {
    const draft = this.deps.views.current();
    if (this.busy || this.editing || !this.study?.item || this.study.item.id !== draft?.note.id) return;
    if (this.study.item.kind === 'fsrs' && (!this.answerShown || !this.ratingAvailable(input.rating))) return;

    if (input.rating === 1 && this.againMenu) {
      this.confirmAgainMenu();
      return;
    }
    const snapshot = this.study,
      item = this.study.item;
    this.busy = true;
    this.renderControls();
    void this.deps.services.enqueue(async () => {
      try {
        await this.deps.services.save();
        const submission = { sessionId: snapshot.sessionId, token: item.token, revision: item.revision };
        let againChildren: AgainChildSelection[] | undefined = input.againChildren;
        if (item.kind === 'fsrs' && input.rating === 1 && !againChildren) {
          const choices = await this.studyRequest('reviewAgainDependents', submission);
          if (choices.length) {
            this.openAgainMenu(choices);
            return;
          }
        }

        const position = item.kind === 'reading' ? this.deps.readingAndMode.currentReadingPosition() : undefined;
        this.study = await this.studyRequest('reviewGrade', {
          ...submission,
          ...input,
          againChildren,
          ...(position === undefined ? {} : { position }),
        });
        if (input.action !== 'soon') {
          this.deps.services.recordUndo({
            run: async applied => {
              await this.deps.services.save();
              this.study = await this.studyRequest('reviewUndo', { eventId: item.token });
              applied();
              if (this.study) await this.present();
              else await this.deps.services.refreshCounts();
            },
          });
        } else {
          this.deps.services.recordUndo({
            run: async applied => {
              await this.deps.services.save();
              this.study = await this.studyRequest('readingUnqueue', { id: item.id });
              applied();
              if (this.study) await this.present();
              else await this.deps.services.refreshCounts();
            },
          });
        }
        await this.present();

        if (item.kind === 'fsrs' && input.rating) {
          const state = await this.studyRequest('nodeStudy', { id: item.id });
          if (state && state.reviewEnabled === false && state.pushEnabled === true)
            this.deps.ui.flashCardNotice(t('上张卡片已进入待办暂停'));
        }
      } finally {
        this.busy = false;
        this.renderControls();
      }
    });
  }

  bury(): void {
    const draft = this.deps.views.current();
    if (this.busy || this.editing || !this.study?.item || this.study.item.id !== draft?.note.id) return;
    const { sessionId, item } = this.study;
    this.busy = true;
    this.renderControls();
    void this.deps.services.enqueue(async () => {
      try {
        await this.deps.services.save();
        const { change, study: next } = await this.studyRequest('buryCard', {
          sessionId,
          token: item.token,
          revision: item.revision,
        });
        this.study = next;
        this.deps.services.recordUndo({
          run: async applied => {
            await this.deps.services.save();
            this.study = await this.studyRequest('undoBuryCard', { change, sessionId });
            applied();
            this.deps.state.clearCardFlags(item.id);
            if (this.study) await this.present();
            else {
              await this.deps.services.open(item.id, undefined, true);
              await this.deps.services.refreshCounts();
            }
          },
        });
        this.deps.state.patchCardFlags(item.id, { buried: true });
        await this.present();
        this.deps.ui.flashCardNotice(t('已搁置到下一个日切点'));
      } finally {
        this.busy = false;
        this.renderControls();
      }
    });
  }

  pauseCard(): void {
    void this.deps.services.enqueue(async () => {
      this.deps.ui.hideStudyMenu();
      const id = this.study?.item?.id || this.deps.views.current()?.note.id;
      if (!id) return;
      await this.deps.services.save();
      const state = await this.studyRequest('nodeStudy', { id });
      const hold = !state?.hold;
      await this.studyRequest('setCardHold', { id, hold });
      this.deps.state.patchCardFlags(id, { hold, reviewEnabled: false, enabled: false });
      this.deps.ui.applyCardBadge();
      this.deps.services.message(
        hold
          ? t('已加入留存判定：先放进暂存点，之后可在浏览卡片里取消或删除。')
          : t('已取消留存判定：卡片回到待办/复习流程。'),
      );
      this.deps.services.recordUndo({
        run: async applied => {
          await this.studyRequest('setCardHold', { id, hold: !hold });
          applied();
          const flags = await this.studyRequest('nodeStudy', { id });
          if (flags) this.deps.state.patchCardFlags(id, flags);
          this.deps.ui.applyCardBadge();
          await this.deps.services.refreshCounts();
          this.deps.services.message(
            !hold ? t('已撤销：卡片回到留存判定。') : t('已取消留存判定：卡片回到待办/复习流程。'),
          );
        },
      });
    });
  }

  pauseReview(): void {
    void this.deps.services.enqueue(async () => {
      this.deps.ui.hideStudyMenu();
      if (!this.study?.item || this.study.item.kind !== 'fsrs') return;
      await this.deps.services.save();
      const { sessionId, item } = this.study;

      const { change, study: next } = await this.studyRequest('pauseCard', {
        sessionId,
        token: item.token,
        revision: item.revision,
      });
      this.study = next;
      this.deps.services.recordUndo({
        run: async applied => {
          const restored = await this.studyRequest('undoPauseCard', { change, sessionId });
          applied();
          this.study = restored;
          this.deps.state.patchCardFlags(item.id, { reviewEnabled: true, pushEnabled: true });
          if (this.study) {
            await this.present();
            this.deps.views.tree().reveal(item.id);
          } else {
            await this.deps.services.open(item.id, undefined, true);
          }
          this.deps.ui.applyCardBadge();
          this.deps.services.message(
            this.study?.pauseUndoStale
              ? t('卡片期间已有新的排程变化，未覆盖新状态；已按当前状态保持待办暂停。')
              : t('已撤销：卡片恢复暂停前的排程。'),
          );
        },
      });
      this.deps.state.patchCardFlags(item.id, { reviewEnabled: false, pushEnabled: true });

      await this.present();
      this.deps.ui.applyCardBadge();
      this.deps.ui.flashCardNotice(t('上张卡片已进入待办暂停'));
    });
  }

  async toggleEditing(): Promise<void> {
    const draft = this.deps.views.current();
    if (this.busy || this.study?.item?.kind !== 'fsrs' || this.study.item.id !== draft?.note.id) return;
    await this.deps.services.save();
    this.editing = !this.editing;
    if (this.editing) {
      if (this.deps.readingAndMode.editorMode() === 'reading') this.deps.readingAndMode.setEditorMode('live');
      if (this.study.item.kind === 'fsrs') this.answerShown = true;
      await this.deps.services.open(this.study.item.id, undefined, true);
    } else {
      const previous = this.study.item.id;
      const next = await this.refreshSnapshot();
      if (next?.item?.id === previous) await this.deps.services.open(previous, undefined, true);
      else await this.present();
    }
  }

  async setPriority(node: TreeNode, priority: number | null): Promise<boolean> {
    if (node.priority === priority) return false;
    const previousPriority = node.priority ?? null;
    const active = this.study,
      item = active?.item;
    const draft = this.deps.views.current();
    const reading =
      active && item?.kind === 'reading' && item.id === node.id && draft?.note.id === node.id
        ? {
            sessionId: active.sessionId,
            token: item.token,
            revision: item.revision,
            position: this.deps.readingAndMode.currentReadingPosition(),
          }
        : undefined;
    if (reading) await this.deps.services.save();
    const reordered = await this.studyRequest('setPriority', { id: node.id, priority, reading });
    node.priority = priority;
    this.deps.views.tree().update(node);
    if (draft?.note.id === node.id) draft.note.priority = priority;
    this.deps.services.recordUndo({
      run: async applied => {
        await this.studyRequest('setPriority', { id: node.id, priority: previousPriority });
        node.priority = previousPriority;
        this.deps.views.tree().update(node);
        const cur = this.deps.views.current();
        if (cur?.note.id === node.id) cur.note.priority = previousPriority;
        applied();
        if (this.study) {
          await this.refreshSnapshot();
          await this.present();
        }
      },
    });
    if (!reordered) return false;
    this.study = reordered;
    await this.present();
    return true;
  }

  async refreshAfterSettings(): Promise<void> {
    if (!this.study) return;
    const previous = this.study.item?.id;
    const next = await this.refreshSnapshot();
    if (!next) return;
    if (next.item?.id !== previous) await this.present();
    else this.applyPresentation();
  }
}
