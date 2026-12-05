import { mountAddCardWindow } from './add-card';

export type WindowFlags = {
  mode: 'main' | 'review' | 'system' | 'card' | 'browser' | 'add';

  isSolo: boolean;
  cardId: string | null;
  addFolderId: string | null;
  addReviewDeckId: string | null;
  browseStatus?: 'conflict';
  browseCard: string | null;
  browseZone: 'main' | 'review' | 'system';
};

export function readWindowFlags(search: string): WindowFlags {
  const params = new URLSearchParams(search);
  const card = params.get('card');
  const add = params.get('add') === '1';
  const browser = params.get('browser') === '1';
  const review = params.get('review') === '1';
  const system = params.get('system') === '1';
  const rawZone = params.get('zone');
  const mode: WindowFlags['mode'] = add ? 'add' : browser ? 'browser' : card ? 'card' : review ? 'review' : system ? 'system' : 'main';
  return {
    mode,
    isSolo: add || browser,
    cardId: mode === 'card' ? card : null,
    addFolderId: add ? params.get('folderId') : null,
    addReviewDeckId: add ? params.get('reviewDeckId') : null,
    browseStatus: params.get('status') === 'conflict' ? 'conflict' : undefined,
    browseCard: params.get('select'),
    browseZone: rawZone === 'review' || rawZone === 'system' ? rawZone : 'main',
  };
}

export type SoloWindowDeps = {
  request: <T = any>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  message: (text: string) => void;
  closeWindow: () => void;
  browser: { open(status?: 'conflict', card?: string | null, zone?: 'main' | 'review' | 'system'): void };
};

export async function mountSoloWindow(flags: WindowFlags, deps: SoloWindowDeps): Promise<boolean> {
  if (!flags.isSolo) return false;
  if (flags.mode === 'add') {
    await mountAddCardWindow({
      reviewDeckId: flags.addReviewDeckId,
      request: deps.request,
      enqueue: deps.enqueue,
      message: deps.message,
      close: deps.closeWindow,
    });
    return true;
  }
  document.body.classList.add('solo-browser');
  deps.browser.open(flags.browseStatus, flags.browseCard, flags.browseZone);
  return true;
}
