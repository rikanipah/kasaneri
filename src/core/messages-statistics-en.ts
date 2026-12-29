/** 学习日历、曲线与评价统计的英文文案。 */
export const statisticsEnglish = {
  '{0}学习历史分页没有前进，已停止加载。': '{0} history did not advance. Loading stopped.',
  '{0}学习历史未完整加载（已取 {1} / 共 {2} 条）。': '{0} history is incomplete ({1} of {2} records loaded).',
  '卡片历史数据无效。': 'Invalid card history.',
  '对端学习历史加载中断（已加载 {0} / 共 {1} 条）：{2}': 'Peer history interrupted ({0} of {1} records loaded): {2}',
  '对端当前学习历史 {0} 条已全部加载。': 'Loaded all {0} current study records from the peer.',
  '对端当前学习历史接口不可用，本列仅显示该条对端冲突操作。':
    'Peer history is unavailable. Only the conflicting action is shown.',
  '对端当前学习历史未加载，本列仅显示该条对端冲突操作。':
    'Peer history has not loaded. Only the conflicting action is shown.',
  '对端版本不支持按需获取当前学习历史。': 'This peer version does not support study history requests.',
  '对端返回的学习历史数据无效。': 'The peer returned invalid study history.',
  '当前资料库未启用卡片内容同步，不能获取对端当前学习历史。': 'Enable content sync to request peer study history.',
  '无法确定对端设备，不能按需获取对端当前学习历史。': 'The source device is unknown. Cannot request its study history.',
  '本库未与对端共享或同步已暂停，不能获取对端当前学习历史。': 'Peer history requires an active share and enabled sync.',
  '正在按需加载对端当前学习历史…': 'Loading current peer study history…',
  '{0}–{1} 天前': '{0}–{1} days ago',
  '尚未到来': 'Upcoming',
  '复习算法演示': 'Review algorithm demo',
  '模拟复习': 'Simulated reviews',
  '距上次复习 {0}': 'Since last review · {0}',
  '记忆可提取性 {0}%': 'Retrievability · {0}%',
  '记忆稳定期 {0}': 'Stability · {0}',
  '目标记忆率 {0}%': 'Desired retention {0}%',
  '曲线虚线段表示假设不再复习时的预测。': 'The dashed continuation assumes no further reviews.',
  '竖线为复习回升，水平虚线为目标记忆率 {0}%。':
    'Vertical rises mark reviews. The horizontal line marks the {0}% retention target.',
  '模拟复习 · 使用当前模型，示例中的评价不计入历史。':
    'Simulated reviews with the current model. These ratings are excluded from your history.',
  '第 {0} 天': 'Day {0}',
  '目标': 'Target',
  '逐日工作量 · 第 1 天为今天，柱高表示评价次数': 'Daily workload · Day 1 is today. Bar height shows review count.',
  '自定义模型参数': 'Custom model parameters',
  '模型默认参数': 'Default model parameters',
  '估算最低建议留存率': 'Estimate minimum recommended retention',
  '正在估算最低建议留存率…': 'Estimating minimum recommended retention…',
  '最低建议留存率暂不可用。{0}': 'Minimum recommended retention is unavailable. {0}',
  '最低建议留存率约为 {0}%': 'Estimated minimum recommended retention · {0}%',
  '每档模拟 {0} 张新卡，观察 {1} 天。最低单位记忆成本指数为 {2}。':
    'Simulated {0} new cards per target over {1} days. Minimum cost index per unit of memory · {2}.',
  '在 70% 至 97% 的目标留存率中比较单位记忆成本。首次评价为“良好”，随后按模型遗忘概率模拟“重来”或“良好”。':
    'Compares the cost per unit of memory at retention targets from 70% to 97%. Each card starts with Good. Subsequent Again and Good ratings follow the model’s forgetting probability.',
  '只估算长期复习，不计日内步骤、轻松日等额外调整。':
    'Only long-term reviews are simulated. Intraday steps, easy days and other adjustments are excluded.',
  '实验性新卡估算。仅使用本牌组已生效的参数，不合并子牌组。':
    'Experimental estimate for new cards. Uses this deck’s effective parameters only, excluding subdecks.',
  '实验性新卡估算。仅使用已生效的全局默认配置，不合并各牌组。':
    'Experimental estimate for new cards. Uses the current global defaults only, without pooling decks.',
  '建议值仅供参考，与历史评价通过率分开计算。不会修改设置或排程。':
    'For reference only. Calculated separately from the historical pass rate. Settings and schedules stay unchanged.',
  '本牌组及子牌组': 'This deck and its subdecks',
  '实验性估算 · {0}。使用已生效的设置，不含未保存的修改。各档百分比为假设目标留存率，仅供参考。':
    'Experimental estimate · {0}. Uses saved settings and excludes unsaved changes. Percentages are hypothetical retention targets for comparison.',
  '含今天共 {0} 个学习日，每日 {1} 换日。已模拟 {2}/{3} 张卡，范围内有 {4} 条历史评价。':
    '{0} study days including today, starting at {1}. Simulated {2}/{3} cards with {4} past ratings in scope.',
  '所有模型合计 · {0}': 'All models combined · {0}',
  '{0} · 模拟 {1}/{2} 张 · 历史评价 {3} 条': '{0} · {1}/{2} cards simulated · {3} past ratings',
  '没有可模拟的卡片，估算不可用。': 'Estimate unavailable. No cards could be simulated.',
  '按本牌组评价抽样 {0} 张，按同模型评价抽样 {1} 张，无样本按“良好”估算 {2} 张。':
    'Rating samples by card · Own deck {0}, same model {1}, assumed Good without history {2}.',
  '历史不完整 {0} 张': 'Incomplete history ({0})',
  '缺少快轨 {0} 张': 'Missing fast track ({0})',
  '记忆状态无效 {0} 张': 'Invalid memory state ({0})',
  '模型计算失败 {0} 张': 'Model calculation failed ({0})',
  '已跳过 · {0}': 'Skipped · {0}',
  '只模拟已启用且未锁定的复习卡。沿用当前到期日，按已启用的抖动、轻松日和负载均衡调整后续间隔。':
    'Only enabled, unlocked review cards are simulated. Current due dates are preserved. Later intervals use fuzz, easy days and load balancing when enabled.',
  '本牌组不足 50 条评价时，按范围内同模型的评价抽样。不计短期重复和每日上限。':
    'Decks with fewer than 50 ratings use ratings from the same model in scope. Short-term repeats and daily limits are excluded.',
  '工作量估算不可用。{0}': 'Workload estimate unavailable. {0}',
  '已学卡缺少记忆状态，记忆预测不可用。': 'Memory forecast unavailable because memory state is missing.',
  '复习历史不完整，未重算历史曲线。保留原有记忆状态。':
    'History is incomplete. The historical curve was skipped and the memory state was preserved.',
  '历史积压': 'Backlog',
  '今天到期': 'Due today',
  '未来到期': 'Due after today',
  '{0}–{1} 天后': 'In {0}–{1} days',
  '当前状态与未来预测不可用。': 'Current state and forecast unavailable.',
  '假设不再复习，按当前牌组参数预测。': 'Forecast using current deck parameters, assuming no further reviews.',
  '历史评价已抽样绘制，图形为近似结果。':
    'The chart is approximate because historical ratings were sampled for display.',
  '抽样近似值：{0}': 'Sample estimate: {0}',
  '范围外卡片': 'Cards outside the range',
  '最高天数': 'Maximum days',
  '完整坐标': 'Full range',
  '今日评价 {0} 次，其中 {1} 次记录了用时，共 {2}': '{0} ratings today. Time recorded for {1} ratings totaled {2}.',
  '以下用时仅统计有记录的评价，另有 {0} 次缺少耗时。':
    'Only recorded times are included. Time was missing for {0} ratings.',
  '已记录用时（秒）': 'Recorded time (seconds)',
  '所选时段没有耗时记录。': 'No time recorded for this period.',
  '今日评价 {0} 次，耗时不可用': '{0} ratings today. Duration unavailable.',
  '今日评价 {0} 次，用时 {1}（平均 {2} 秒/次）': '{0} ratings today in {1} ({2} seconds per rating)',
  '答对率：{0}%（学习 {1} · 复习 {2} · 重学 {3} · 筛选复习 {4}）':
    'Pass rate: {0}% (Learning {1} · Review {2} · Relearning {3} · Filtered {4})',
  '所选时段有评价缺少耗时记录，无法计算总用时。':
    'Total time is unavailable because some ratings in this period lack timing data.',
  '筛选复习': 'Filtered reviews',
  '不可用': 'Unavailable',
  '通过率': 'Pass rate',
  '用时（秒）': 'Time (s)',
  '正在加载统计…': 'Loading statistics…',
  '复习卡片': 'Review cards',
  '待办卡片': 'Todo cards',
  '分开统计留存判断 / 已搁置的卡片': 'Separate hold / buried cards',
  '常规待办（已评价）': 'Regular todo (rated)',
  '待办暂停检测卡': 'Paused review cloze',
  '筛选牌组…': 'Filter decks…',
  '筛选目录…': 'Filter folders…',
  '无匹配项': 'No matching items',
  '每日待办动作': 'Daily todo actions',
  '期间待办动作': 'Todo actions in period',
  '处理天数': 'Active days',
  '平均（只计处理天）': 'Average (active days)',
  '今日处理了 {0} 次待办（读完 {1} · 稍后 {2} · 完成 {3}）':
    'Processed {0} todo actions today (Read {1} · Later {2} · Done {3})',
  '按学习日统计，近几天含今天。计入复习、筛选复习和上次间隔至少 1 天的学习与重学。重来为失败，其余评价为通过。':
    'Rolling periods include today and use study days. Includes regular and filtered reviews, plus learning and relearning with a previous interval of at least one day. Again fails. Other ratings pass.',
};
