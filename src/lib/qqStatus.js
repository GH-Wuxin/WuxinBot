export function oneBotOnline(status) {
  return status?.transportConnected === true && status.apiReachable === true
    && status.accountOnline === true && status.heartbeatFresh === true && status.heartbeatGood !== false;
}

const phases = {
  checking: ['正在检查', '正在核对机器人账号和连接。'],
  stopped: ['QQ 服务未启动', '启动 NapCat 后可以在这里登录。'],
  starting: ['QQ 启动中', '其他组件可以继续启动，登录入口就绪后会自动显示。'],
  config: ['WebUI 未配置', '请检查当前 NapCat 的 WebUI 配置和端口。'],
  unverified: ['无法确认实例', '请核对运行控制里的 NapCat 启动文件和专用用户目录。为保护其他 QQ，登录和重启已禁用。'],
  unreachable: ['管理页未连接', '请检查 NapCat 是否启动完成，或打开本机 WebUI 查看。'],
  unknownAccount: ['正在读取账号', '暂时没有读到 QQ 账号信息。'],
  offline: ['QQ 已掉线', 'NapCat 仍保留上次的登录状态。重启机器人 QQ 后可以重新登录。'],
  login: ['等待登录', '请选择登录方式。'],
  backend: ['QQ 已登录', '暂时连不上 WuxinBot 服务。请在运行控制里查看核心服务。'],
  connecting: ['正在连接 OneBot', 'QQ 已登录，正在等待收发连接和心跳。'],
  interrupted: ['OneBot 连接异常', 'QQ 已登录。请检查「集成」里的 HTTP、WebSocket 地址和访问令牌。'],
  online: ['在线', 'QQ 已登录，机器人收发连接正常。'],
};

export function qqStatus(account, transport, delayed = false) {
  let phase = account?.phase || 'checking';
  if (phase === 'login' && account.dropped) return { phase, label: 'QQ 已掉线', detail: '请重新登录机器人账号。', online: false };
  if (phase === 'loggedIn') {
    if (!transport) phase = 'backend';
    else if (oneBotOnline(transport)) phase = 'online';
    else phase = delayed ? 'interrupted' : 'connecting';
  }
  const [label, detail] = phases[phase] || phases.unreachable;
  return { phase, label, detail, online: phase === 'online' };
}
