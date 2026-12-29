import { cutoffLabel } from '../../core/day-cutoff';
/** 库内存档对比的字段名、设置值、事件文案与文本差异高亮格式化。 */

import { t } from '../../core/i18n';
import type { ArchiveEvent } from '../../core/models';
import { diffTextSegments } from '../../core/text-diff';

export function markDifference(body: HTMLElement, text: string, other: string) {
  for (const segment of diffTextSegments(text, other)) {
    if (!segment.changed) {
      body.append(segment.text);
      continue;
    }
    const mark = document.createElement('mark');
    mark.textContent = segment.text;
    body.append(mark);
  }
}

export function fieldTitle(key: string) {
  const labels: Record<string, string> = {
    filename: t('附件文件名'),
    mime: t('文件类型'),
    size: t('文件大小（字节）'),
    relative_path: t('附件相对路径'),
    kind: t('卡片类型'),
    title: t('标题'),
    content: t('正文'),
    answer: t('答案'),
    parent_id: t('上级卡片或文件夹'),
    folder_id: t('所属文件夹'),
    source_id: t('来源卡片'),
    position: t('排序位置'),
    updated_at: t('修改时间'),
    deleted_at: t('删除时间'),
    content_objects: t('正文对象'),
    answer_objects: t('答案对象'),
  };
  return labels[key] ?? key;
}

export function settingName(key: string) {
  const labels: Record<string, string> = {
    fsrsVersion: t('FSRS 模型'),
    readingInitialDays: t('读完初始间隔（天）'),
    readingLaterDays: t('稍后初始间隔（天）'),
    laterFolders: t('文件夹稍后规则'),
    trashRetentionDays: t('回收站保留时间（天）'),
    defaultPriority: t('默认优先级（1 高，9 低）'),
    learningStepFuzz: t('学习步骤抖动'),
    easyDays: t('复习轻松日'),
    readingEasyDays: t('待办轻松日'),
    ignoreRevlogsBefore: t('忽略此前的复习记录'),
    reviewFuzz: t('复习间隔抖动'),
    todayExtraDay: t('追加额度生效日'),
    theme: t('界面主题'),
    customCss: t('自定义样式'),
    enableShortTerm: t('启用短期学习步骤'),
    fsrsWeights: t('FSRS 参数'),
    showHardRating: t('显示「困难」'),
    showEasyRating: t('显示「简单」'),
    learningSteps: t('初学间隔'),
    newOrder: t('新卡片插入位置'),
    newPerDay: t('每天最多新卡'),
    reviewPerDay: t('每天最多复习'),
    dayStartHour: t('待办和记忆的学习日'),
    actualDayStartHour: t('实际日开始时间（时）'),
    relearningSteps: t('重学间隔'),
    learnAheadMinutes: t('学习提前限制（分钟，0 关闭）'),
    newCardsIgnoreReviewLimit: t('新卡不受复习上限影响'),
    newCardGatherOrder: t('新卡收集顺序'),
    directoryDispersion: t('按目录分散出卡'),
    todayExtraNew: t('仅今日追加新卡额度'),
    todayExtraReview: t('仅今日追加复习额度'),
    interdayLearningMix: t('跨日学习与复习的混合'),
    leechThreshold: t('leech 阈值'),
    leechAction: t('leech 处理'),
    buryNew: t('搁置新卡阶段的直接先修父卡至下一学习日'),
    buryReview: t('搁置复习阶段的直接先修父卡至下一学习日'),
    buryLearning: t('搁置学习中的直接先修父卡至下一学习日'),
    prerequisiteReviewDays: t('记忆先修间隔（天）'),
    newReviewOrder: t('新学/复习的先后顺序'),
    reviewOrder: t('复习卡片排列顺序'),
    desiredRetention: t('目标记忆率'),
    maximumInterval: t('最长复习间隔（天）'),
    rescheduleOnChange: t('更改参数后重新计算到期日'),
    loadBalance: t('启用负载均衡'),
    fontFamily: t('正文字体'),
    fontSize: t('正文字号'),
    letterSpacing: t('字间距（px）'),
    readingPerDay: t('每天最多待办'),
    readingPendingDays: t('处理后待评价初始间隔（天）'),
    newCardWaitDays: t('新卡片首次推送等待时间（天）'),
    newCardSortBaseDays: t('新卡片排序基准间隔（天）'),
    readingFuzz: t('待办间隔抖动'),
    shareEasyDays: t('待办与复习保持一致'),
    laterThreshold: t('稍后累计阈值'),
    laterAction: t('达到稍后阈值时'),
    defaultFolderName: t('默认文件夹名称'),
    audioAutoplay: t('音频自动播放'),
    confirmDelete: t('删除前弹确认框'),
    confirmZoneDelete: t('取消分类前确认'),
    confirmTodoReset: t('重置单张卡片的待办数据前确认'),
    confirmBatchTodoReset: t('批量重置卡片待办数据前确认'),
  };
  return Object.hasOwn(labels, key) ? labels[key] : key;
}

function easyDayWeight(weight: unknown) {
  if (weight === 1) return t('正常');
  if (weight === 0.5) return t('减少');
  if (weight === 0.0001) return t('尽量少排');
  return String(weight);
}

export function settingValue(key: string, value: string) {
  if ((key === 'dayStartHour' || key === 'actualDayStartHour') && /^\d+$/.test(value)) return cutoffLabel(Number(value));
  if (value === 'null' && ['newPerDay', 'reviewPerDay', 'readingPerDay'].includes(key)) return t('不限');
  if (value === 'true') return t('开启');
  if (value === 'false') return t('已关闭此项');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return value;
  }
  if ((key === 'easyDays' || key === 'readingEasyDays') && Array.isArray(parsed) && parsed.length === 7) {
    const days = [t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六'), t('周日')];
    return parsed.map((weight, i) => days[i] + '：' + easyDayWeight(weight)).join('\n');
  }
  if ((key === 'learningSteps' || key === 'relearningSteps') && Array.isArray(parsed)) {
    return parsed.length ? parsed.join(' ') : t('（未设置）');
  }
  if (key === 'fsrsWeights' && Array.isArray(parsed)) {
    return parsed.length ? parsed.join(', ') : t('（默认）');
  }
  if (key === 'laterFolders' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed).sort(([a], [b]) => a.localeCompare(b));
    if (!entries.length) return t('（未设置）');
    return entries
      .map(([id, raw]) => {
        const rule = raw && typeof raw === 'object' ? raw : null;
        const parts: string[] = [];
        if (rule && 'threshold' in rule && rule.threshold !== undefined)
          parts.push(t('稍后累计阈值') + ' ' + String(rule.threshold));
        if (rule && 'action' in rule && rule.action !== undefined) {
          parts.push(
            rule.action === 'hold'
              ? t('标注并进入留存判断')
              : rule.action === 'tag'
                ? t('只标注')
                : String(rule.action),
          );
        }
        return id + '：' + (parts.join(' · ') || t('（未设置）'));
      })
      .join('\n');
  }
  if (key === 'laterAction') {
    if (parsed === 'hold') return t('标注并进入留存判断');
    if (parsed === 'tag') return t('只标注');
  }
  if (key === 'leechAction') {
    if (parsed === 'suspend') return t('待办暂停');
    if (parsed === 'tag') return t('只标注');
  }
  return value;
}

export function localTime(value: number | string) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : String(value);
}

export function describeEvent(group: string, event?: ArchiveEvent) {
  if (!event) return '';
  const ratings = [t('重来'), t('困难'), t('良好'), t('简单')];
  const actions: Record<string, string> = {
    read: t('读完'),
    later: t('稍后'),
    dismiss: t('完成'),
    fsrs: t('复习排程'),
    reading: t('阅读排程'),
    schedule: t('排程调整'),
    pause: t('暂停'),
    resume: t('恢复'),
    bury: t('搁置'),
    enroll: t('加入复习'),
    unenroll: t('退回待办'),
  };
  const code = event.action;
  const action =
    group === 'review_log'
      ? t('评分 {0}（{1}）', code, ratings[Number(code) - 1] ?? '—')
      : Object.hasOwn(actions, code)
        ? actions[code]
        : code;
  return [
    event.at == null ? '' : localTime(event.at),
    action,
    event.undone == null ? t('未撤销') : t('已撤销于 {0}', localTime(event.undone)),
  ]
    .filter(Boolean)
    .join(' · ');
}
