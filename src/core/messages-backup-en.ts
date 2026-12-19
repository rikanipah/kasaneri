/** 备份、快照与回收站的英文文案。 */
export const backupEnglish: Readonly<Record<string, string>> = {
  '将暂停本库同步，在库目录旁的 pre-restore 文件夹保存当前快照，再替换本机资料库并重启。本机同步和备份设置保留。已共享的兼容电脑重连后也会先备份再自动回溯，快照之后的旧改动将被替换。恢复记录分叉时暂停同步。继续选择快照？':
    'Sync will pause while a snapshot is saved in pre-restore beside the library directory. The local library will be replaced and the app will restart. Local sync and backup settings stay in place. Compatible shared computers will back up and automatically restore on reconnect, replacing previous changes made after the snapshot. Sync pauses if restore histories diverge. Choose a snapshot?',
  '无法在「{0}」保存回溯前快照，已停止恢复。请检查磁盘空间和目录权限。':
    'Restore stopped because a snapshot could not be saved in “{0}”. Check free space and folder permissions.',
  '快照与回收站': 'Snapshots & Trash',
  '回收站': 'Trash',
  '整库备份': 'Full library backup',
  '单文件快照': 'File snapshots',
  '仅在本机保留最近 24 小时的正文和答案，最多列出最新 300 份。':
    'Text and answers from the last 24 hours stay on this device. Up to 300 recent snapshots are shown.',
  '最近 24 小时没有可恢复的快照。': 'No snapshots available from the last 24 hours.',
  '恢复「{0}」在 {1} 的正文和答案？其他卡片和学习进度保持不变。':
    'Restore the text and answer of “{0}” from {1}? Other cards and study progress will stay unchanged.',
  '已恢复正文和答案。': 'Text and answer restored.',
  '内容相同，无需恢复。': 'The content is unchanged. No restore needed.',
  '读取快照失败：{0}': 'Could not load snapshots: {0}',
  '恢复快照失败：{0}': 'Could not restore snapshot: {0}',
  '正在读取快照…': 'Loading snapshots…',
  '正在恢复快照…': 'Restoring snapshot…',
  '自动备份 = 定时把 data\\library 的完整快照导出到你选的文件夹（内容与「导出快照」一致：数据库 + 附件 + 缓存）。建议放到另一块磁盘或网盘同步目录。':
    'Automatic backups export a full snapshot of the database, attachments, and cache to the folder you choose. You can select a separate disk or a cloud-synced folder.',
  '正在读取备份设置…': 'Loading backup settings…',
  '从未': 'Never',
  '文件夹：{0} · 间隔 {1} 小时 · 上次备份 {2} · 保留 {3}{4}{5}{6}':
    'Folder: {0} · Every {1} h · Last backup: {2} · Keep: {3}{4}{5}{6}',
  '启用自动备份': 'Enable automatic backups',
  '间隔（小时）': 'Interval (hours)',
  '整库备份保留天数（0 = 不清理）': 'Full library backup retention in days (0 keeps all)',
  '选择文件夹…': 'Choose folder…',
  '立即备份': 'Back up now',
  '已备份到：{0}': 'Backed up to: {0}',
  '备份失败：{0}': 'Backup failed: {0}',
  '打开备份文件夹': 'Open backup folder',
  '备份文件是普通文件夹（Kasaneri-快照-<时间>），可以直接拷贝到另一台机器用「导入快照」恢复。':
    'Each backup is a snapshot folder. You can copy it to another machine and select it with Import snapshot.',
  '整库备份默认保留 7 天，每天按 24 小时计算。成功备份后只清理本库到期的受管备份。填 0 保留全部。已有按份数保留的设置在填写天数后切换。':
    'Full backups are kept for 7 days by default. Each day is 24 hours. After a successful backup, only expired managed backups for this library are removed. Enter 0 to keep all. Enter a number of days to replace an existing count limit.',
  '删除的卡片先放进垃圾桶，可以恢复或彻底删除。超过保留天数后自动永久删除；启动时与每 6 小时检查一次。':
    'Deleted cards go to Trash, where you can restore them or delete them permanently. Kasaneri removes expired items at startup and checks again every six hours.',
  '垃圾桶保留天数': 'Days to keep items in Trash',
  '当前垃圾桶': 'Current Trash',
  '正在统计…': 'Counting…',
  '打开垃圾桶': 'Open Trash',
  '立即清理': 'Clean up now',
  '共 ': 'Total: ',
  ' 项，最早的删除于 ': ' items · Oldest deletion: ',
  '垃圾桶是空的。': 'Trash is empty.',
  '清理完成：永久删除 {0} 项。': 'Cleanup complete. Permanently deleted items: {0}.',
  '「撤销删除」在正文没有可撤销编辑时可用 Ctrl+Z，或在垃圾桶里手动恢复。彻底删除会连同复习记录一起删除，不可恢复。':
    'When the editor has no text edits to undo, Ctrl+Z restores the last deleted item. Items can also be restored from Trash. Permanent deletion includes the item’s review history.',
};
