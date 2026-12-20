/** 备份、快照与回收站的英文文案。 */
export const backupEnglish: Readonly<Record<string, string>> = {
  '两端都发起过强制同步，已阻止覆盖。请在要保留的设备上重新确认强制同步。':
    'Both devices initiated a forced sync. Replacement was blocked. Confirm forced sync again on the device you want to keep.',
  '当前库没有已接受共享的设备。': 'No device has accepted sharing for this library.',
  '以此端为准强制同步各端': 'Force sync from this device',
  '确认以本机覆盖': 'Overwrite from this device',
  '请在主窗口打开这座库后操作。': 'Open this library in the main window first.',
  '本机当前生效的卡片、排程和附件将覆盖其他共享端的独有改动。各端覆盖前先自动存档，清除待处理冲突。普通同步保持暂停，恢复同步后传递。本机将重启。':
    'The current cards, schedules and attachments on this device will overwrite changes unique to the other shared devices. Each device saves an archive before replacement and clears pending conflicts. Sync stays paused until you resume it to transfer the changes. This app will restart.',
  '体系归属': 'System placement',
  '卡片与目录': 'Cards and folders',
  '卡片关系': 'Card relationships',
  '复习排程': 'Review schedule',
  '复习牌组': 'Review decks',
  '学习操作': 'Study actions',
  '学习设置': 'Study settings',
  '牌组参数': 'Deck parameters',
  '评分记录': 'Ratings',
  '阅读排程': 'Reading schedule',
  '阅读记录': 'Reading history',
  '附件': 'Attachments',
  '附件引用': 'Attachment references',
  '迁移或恢复整库请使用备份包。请勿直接复制或覆盖资料库目录。':
    'Use a backup package to transfer or restore a library. Do not copy or overwrite the library folder directly.',
  '存档': 'Archives',
  '日常自动存档': 'Daily autosave',
  '手动存档': 'Manual archive',
  '回溯前': 'Before restore',
  '升级前': 'Before upgrade',
  '强制同步前': 'Before forced sync',
  '比较并回溯': 'Compare and restore',
  '删除存档': 'Delete archive',
  '确定删除这份手动存档？其他版本不受影响。': 'Delete this manual archive? Other versions will be kept.',
  '回溯整个资料库': 'Restore entire library',
  '回溯整个资料库到 {0}？回溯前会自动存档，其他存档保留。':
    'Restore the entire library to {0}? The current state will be archived first. Other archives will be kept.',
  '当前版本': 'Current version',
  '所选版本': 'Selected version',
  '还没有存档。': 'No archives yet.',
  '共 {0} 项变化': '{0} changes',
  '手动存档永久保留，自动存档保留 7 天。':
    'Manual archives are kept until deleted. Automatic archives are kept for 7 days.',
  '请在主窗口打开这座库后回溯。': 'Open this library in the main window to restore it.',
  '只读恢复': 'Read-only recovery',
  '查看可读内容': 'View readable data',
  '另行导出': 'Export separately',
  '卡片与历史分开显示。仅导出校验通过的附件。恢复备份将另建独立资料库。':
    'Cards and history are displayed separately. Only verified attachments are exported. Restoring a backup creates an independent library.',
  '已恢复到独立资料库，请重新打开。': 'Restored to an independent library. Please reopen it.',
  '资料库完整性校验失败，主库与算法历史库的版本不匹配，已阻止写入。':
    'Library and learning history versions do not match. Writes have been blocked.',
  '将暂停本库同步，在库目录旁的 pre-restore 文件夹保存当前快照，再替换本机资料库并重启。本机同步和备份设置保留。已共享的兼容电脑重连后也会先备份再自动回溯，快照之后的旧改动将被替换。恢复记录分叉时暂停同步。继续选择快照？':
    'Sync will pause while a snapshot is saved in pre-restore beside the library directory. The local library will be replaced and the app will restart. Local sync and backup settings stay in place. Compatible shared computers will back up and automatically restore on reconnect, replacing previous changes made after the snapshot. Sync pauses if restore histories diverge. Choose a snapshot?',
  '无法在「{0}」保存回溯前快照，已停止恢复。请检查磁盘空间和目录权限。':
    'Restore stopped because a snapshot could not be saved in “{0}”. Check free space and folder permissions.',
  '快照与回收站': 'Snapshots & Trash',
  '导入 Anki': 'Import from Anki',
  '导入 Markdown': 'Import Markdown',
  '导入到复习区，保留牌组层级，重复的卡片自动跳过。':
    'Import into Review. Deck hierarchy is kept and duplicates are skipped.',
  '文件夹对应体系文件夹，Markdown 文件作为提取卡导入体系树，重复的文件自动跳过。':
    'Import Markdown files as extracts in the System tree. Folders are preserved and duplicate files are skipped.',
  '导出 Anki 集合包（.colpkg）': 'Export Anki collection (.colpkg)',
  '导出 Markdown 文件夹': 'Export Markdown folder',
  '导出复习牌组中的检测卡。在 Anki 中恢复会替换目标集合。仅保留兼容的复习数据，取消勾选后按新卡导出。待办算法和记录请用整库备份保存。':
    'Export review cards by deck. Restoring in Anki replaces its collection. Uncheck memory data to export as new cards without compatible review history. Use a full backup for To-do settings and history.',
  '按体系树导出文件夹、正文和附件，不包含学习记录。':
    'Export folders, text and attachments from the System tree without study history.',
  '保留记忆数据': 'Include scheduling and review history',
  '包含媒体': 'Include media',
  '导出 Anki 集合包…': 'Export Anki collection…',
  '导出 Markdown 文件夹…': 'Export Markdown folder…',
  '正在导出…': 'Exporting…',
  '已导出 {0} 张卡片、{1} 个附件至 {2}': 'Exported {0} cards and {1} attachments to {2}',
  '选择导出文件夹': 'Choose export folder',
  '请在当前资料库之外选择导出文件夹。': 'Select a folder outside the current library.',
  '导出未完成。': 'The export could not be completed.',
  '缺少附件：{0}': 'Missing attachment: {0}',
  '回收站': 'Trash',
  '整库备份': 'Full library backup',
  '有窗口未完成保存，已停止备份。请检查草稿后重试。':
    'Backup stopped because a window could not save its changes. Check your drafts and try again.',
  '备份中的资料库和学习历史不匹配。请选择同一次备份的完整文件。':
    'The library and study history do not match. Choose a complete backup from a single point in time.',
  '备份目录：{0}': 'Backup folder: {0}',
  '首次备份时选择文件夹。': 'Choose a folder on your first backup.',
  '正在备份…': 'Backing up…',
  '已恢复为独立资料库「{0}」。': 'Restored as a separate library “{0}”.',
  '导入备份包…': 'Import backup…',
  '导入旧快照文件夹…': 'Import legacy snapshot folder…',
  '备份包含资料库、附件和保留的历史版本。备份后本库同步保持暂停。导入时新建独立资料库，原库不变。':
    'Backups include the library, attachments and retained versions. Sync stays paused after backup. Import creates a separate library and leaves the original unchanged.',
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
  '自动备份会定期将当前资料库、附件和缓存保存到所选文件夹。建议选择另一块磁盘或网盘同步目录。':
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
