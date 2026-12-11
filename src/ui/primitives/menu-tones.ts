/** 上下文菜单语义色调表与 DOM 样式标记工具。 */
export type MenuTone = 'topic' | 'extract' | 'cloze' | 'related' | 'prerequisite' | 'neutral' | 'white';

const MENU_TONES: Readonly<Record<string, MenuTone>> = {
  主题: 'topic',
  提取: 'extract',
  检测卡: 'cloze',
  '新建…卡片': 'white',
  新建父卡片: 'neutral',
  新建同级卡片: 'neutral',
  新建子卡片: 'neutral',
  新建关联卡片: 'related',
  新建主题卡片: 'topic',
  新建检测卡片: 'cloze',
  新建提取卡片: 'extract',
  '转换为…': 'white',
  转换为关联: 'related',
  定向直属卡片: 'white',
  定向直属父卡片: 'white',
  定向直属同级卡片: 'white',
  定向直属并列卡片: 'white',
  定向直属子卡片: 'white',
  转为关联卡片: 'related',
  转为关联父卡: 'related',
  转为关联同级卡: 'related',
  转为关联子卡: 'related',
  新建主题: 'topic',
  新建子主题: 'topic',
  新建主题子卡片: 'topic',
  转换为主题: 'topic',
  新建提取: 'extract',
  新建提取子卡片: 'extract',
  转换为提取: 'extract',
  新建检测卡: 'cloze',
  '新建检测子卡片(空)': 'cloze',
  先修检测子卡片: 'cloze',
  '添加检测子卡片(空)': 'cloze',
  添加先修卡片: 'prerequisite',
  添加先修子卡片: 'prerequisite',
  添加先修父卡片: 'prerequisite',
  添加主题子卡片: 'topic',
  添加关联卡片: 'related',
  添加同级关联卡片: 'related',
  添加父级关联卡片: 'related',
  添加子级关联卡片: 'related',
  转换为检测卡: 'cloze',
  新建同级关联卡片: 'related',
  新建父级关联卡片: 'related',
  新建子级关联卡片: 'related',
};

export function applyMenuTone(button: HTMLElement, label: string, tone = MENU_TONES[label]): void {
  if (tone) button.classList.add('tone-' + tone);
}

export function markMenuTones(menu: HTMLElement): void {
  menu.classList.toggle('has-tones', !!menu.querySelector('[class*="tone-"]'));
}
