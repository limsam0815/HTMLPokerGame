export const APP_META = {
  projectName: '项目01《HTML经典德州扑克》',
  initializationStatus: '工程初始化成功。',
  currentState: '扑克规则与正式游戏界面尚未实现。',
  purpose: '此页面仅用于验证构建与运行环境。',
} as const;

export function getInitializationMessage(): string {
  return `${APP_META.projectName}：${APP_META.initializationStatus}`;
}

