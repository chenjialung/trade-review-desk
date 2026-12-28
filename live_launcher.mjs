/**
 * 实时看盘「一键就绪」的公开占位实现。
 *
 * 原开发环境里这一步会尝试拉起作者本机的代理客户端与 MT5，并调整 Windows 系统代理；
 * 那些脚本包含本机路径和私人环境配置，不随公开仓库发布。
 *
 * 公开版保留相同的返回结构：请先自行启动网络代理（如需要）和 MT5 终端，
 * 点击实时看盘仍会正常打开；只是不再自动启动或重启任何外部程序。
 */
export async function prepareLiveEnvironment() {
  return {
    ok: false,
    proxy: { ready: false, started: false, restarted: false, auxStarted: false },
    mt5: { ready: false, started: false },
    steps: ['公开版不包含本机代理与 MT5 自动启动配置，请手动启动网络代理（如需要）和 MT5 终端后重试'],
    error: 'local_launcher_not_included',
  };
}
