export const SETTINGS_SECTIONS = [
  {id:'team', title:'接口人与团队', icon:'group', summary:'选择接口人的模型，并安排幕僚如何协作。'},
  {id:'time', title:'时间与提醒', icon:'clock', summary:'设置工作区时区和接收提醒的方式。'},
  {id:'schedules', title:'定时安排', icon:'calendar', summary:'查看下一次提醒，停用或恢复已有安排。'},
  {id:'mobile', title:'手机访问', icon:'phone', summary:'管理手机入口、访问端口和登录密码。'},
  {id:'connectors', title:'链接器', icon:'link', summary:'让 DSH 接入你需要的工具，并核对每项授权。'},
  {id:'data', title:'资料与诊断', icon:'work', summary:'查看资料位置和接口人的工具范围。'},
] as const

export type SettingsSection = typeof SETTINGS_SECTIONS[number]['id']
export const DEFAULT_SETTINGS_SECTION = SETTINGS_SECTIONS[0].id

export function isSettingsSection(value: string | undefined): value is SettingsSection {
  return SETTINGS_SECTIONS.some(section => section.id === value)
}
