# dsh-idle-unload · 后台轻休眠与会话预览

纯客户端插件，按 DSH Desktop `0.3.0-rc.2` 的客户端接口核对过，也适用于 `0.2.2-rc.5` 起的版本。**默认不刷新页面**，不改 Host、DSH 核心、皮肤或会话日志，不需要 Electron 桥。

## 为什么

长会话运行一段时间后，渲染器里驻留着整份转录、解码后的字体、皮肤的样式表，以及 Chromium 的布局与光栅缓存。实测同一个实例：长会话运行中约 1.3GB，刚启动约 0.7GB，而皮肤本身在正确口径下的成本≈0——能交回的内存主要在渲染器里，而插件拿不到宿主会话的卸载入口。

所以本插件默认只做最保守的一件事：窗口**隐藏**且**闲置**到阈值时，把自己的聊天视图切走，让宿主卸下当前会话的渲染，返回时靠宿主的聊天锚点恢复。整页重载作为可选项保留，因为它是唯一能把渲染器内存真正交还的手段，代价是滚动位置等临时状态。

## 安装

1. 把本目录克隆或下载到本地任意位置。
2. 在 DSH 的插件管理里以本地目录安装（`link:` 方式），或手动在 profile 的 `package.json` 里加依赖，并把包名加进 `dsh.profile.bundles`：

   ```json
   {
     "dependencies": { "dsh-idle-unload": "link:E:/path/to/dsh-idle-unload" },
     "dsh": { "profile": { "bundles": ["…", "dsh-idle-unload"] } }
   }
   ```
3. 重启 DSH Desktop，让新的客户端清单生效。

## 使用

在 **设置 → 通用设置 → 后台闲置** 选择模式和分钟数。默认 15 分钟，修改数字后按 Enter 或移开焦点保存。原来设置的时长和停用状态继续生效。偏好存在浏览器本地，同源窗口共享；计时、面板和重载次数由每个窗口独立管理。

| 模式 | 什么时候发生 | 效果与边界 |
| --- | --- | --- |
| 轻休眠（默认） | 聊天窗口连续隐藏且空闲达到阈值，复查通过 | 切换到插件自己的 `main` 面板，卸下聊天视图，不释放宿主当前会话引用。返回前台、发生交互或检测到新任务和待确认事项时恢复。 |
| 安全重载（可选） | 独立使用同一套检查，不先轻休眠 | 每段连续隐藏最多尝试一次整页刷新。可能丢失滚动位置、选区、临时界面状态。不能保证 Chromium 会归还多少内存。 |
| 关闭 | 不自动切换或重载 | 保留右键预览和只读诊断。彻底停用请用 DSH 插件管理。 |

**右键会话或点会话的「…」→ 快速预览**。弹窗只读展示最多最近 3 轮提问与回答的摘要，不代替完整记录。选「打开会话」才执行宿主原生导航，可能启动目标 Agent。关闭、按 Esc 或点弹窗外部可退出预览。切换会话前请留意当前输入框中尚未发送的附件，手动打开其他会话仍遵循 DSH 原有行为。

- 仅在点预览后读数据，优先复用 DSH 的 `turnOutline`；没有时通过 `ctx.remote.session.projections({ sessionId }, signal)` 被动读取一次。只截取最后 3 轮给弹窗，不预取、不额外保活会话，也不把查询目标加入 `refreshProjections` 的重连列表。
- 只读请求可能使 Host 解析整份日志并返回完整投影集，不等于只传输三条消息。关闭预览会取消在途请求；15 秒超时后可手动重试。没有摘要、需要迁移或没有权限时不给出虚构内容，不降级为自动打开。进行中的轮次可能暂时没有回复摘要。
- 轻休眠仅减少当前聊天视图的渲染负担。Host Agent、当前会话数据、右栏、皮肤及其他插件仍可能驻留。恢复位置依靠宿主的聊天锚点机制，插件不保存像素位置、对话正文或草稿。**没有实测的内存节省承诺。**

## 安全条件

1. 每 15 秒检查一次，必须是 `document.visibilityState === 'hidden'`。窗口仅失焦不算隐藏。进入隐藏时重新计时，不把之前在前台的空闲累计进来。后台计时器可能被节流。
2. 必须处于聊天面板、连接有效、主会话明确、历史已打开且无加载或提交错误。需要恰好一个已挂载的普通聊天输入框；空白首页、切换中、多个嵌入编辑器或缺少必需状态时跳过。
3. 排除 Client 已知的运行中会话、待审批、待提问及其他交互、队列和打开的对话框。检查当前会话的提交、首轮等待、输入阶段、附件 ID、下一轮与下一步队列。安全重载还排除其他已知保留的会话绑定。纯文本草稿不拦截，持久化仍由宿主负责。插件不轮询所有冷会话，不能覆盖尚未同步给当前 Client 的状态。
4. 候选动作先等 5 秒，期间订阅实时状态；前台活动、导航变化或新风险会撤销，执行前再同步复查。检测以宿主公开状态为限：DSH 不暴露未提交导航的只读信号，无法保证识别所有外部异步导航。其他面板已被选中时绝不主动切回聊天。
5. 休眠时借用**当前绑定的实时数据源**，不靠卸载前保存的输入快照。只离开自己仍持有的面板；即使中途改成重载，也不在同段隐藏内继续重载。重载标记先写入并读回 `sessionStorage`，失败则跳过；重载调用失败也不反复尝试。重新可见后才解除限制。

## 诊断与皮肤接口

```js
window.dshIdleUnload?.status()       // { version: 1, mode, phase, previewOpen }
window.dshIdleUnload?.checkNow()     // 只读，返回 visible / active / ready / 具体拦截原因等
window.dshIdleUnload?.minutes()      // 当前阈值
window.dshIdleUnload?.idleMs()       // 自最近一次活动或可见性变化以来的毫秒数
window.dshIdleUnload?.draftImages()  // 兼容旧名称：所有未发送附件数；没有可用输入框时为 null
window.dshIdleUnload?.events()       // 最近 50 条本地事件
```

`0.2.0` 起，`checkNow(true)` 和不带参数完全相同，**不能强制触发**。原来的全页面 DOM 变更观察器及 `churn()` 已移除。`events()` 记录 `armed`、`cancelled`、`blocked`、`sleep`、`wake`、`composer ready`、`reload`、`gap`、`longtask` 等事件，不记会话 ID 或内容。`gap` 也可能来自后台节流，不代表一定卡顿；`composer ready.delayMs` 是请求恢复到同一输入框重新挂载的时间，不是整页首帧耗时。

AcidSkin 已转发原生会话菜单，预览不需要专用桥。皮肤若要暂停动画或忽略休眠切换，可选用版本化**只读**信号；无依赖、无操作接口。监听器应随皮肤自己的 `ctx.effect` 释放。未安装或收到 `disposed` 时按正常显示处理。

```js
ctx.effect(() => {
  const sync = () => {
    const state = window.dshIdleUnload?.status?.();
    const asleep = state?.version === 1 && state.phase === 'sleeping';
    // 在这里更新皮肤自己的状态，而不是改动插件或宿主 DOM。
  };
  window.addEventListener('dsh-idle-unload:change', sync);
  sync();
  return () => window.removeEventListener('dsh-idle-unload:change', sync);
});
```

`event.detail` 和 `status()` 的字段相同：`version: 1`、`mode: 'sleep' | 'reload' | 'off'`、`phase: 'awake' | 'armed' | 'sleeping' | 'disposed'`、`previewOpen: boolean`。返回冻结的快照。接口不传摘要、目标 ID、附件、草稿或控制函数。

偏好键保留 `dsh-idle-unload:enabled`（`0` 停用）和 `dsh-idle-unload:minutes`（非正数或非数字回退 15）；`dsh-idle-unload:mode` 仅显式 `reload` 才允许整页重载。`dsh-idle-unload:events` 是本地环形记录。使用同源存储，端口或浏览器配置变化可能导致设置不共享。

## 开发和验证

`client.js` 是浏览器直接加载的单文件工厂，无构建步骤；`index.js` 是无状态 Host 入口。已经用 `link:` 装过之后，改 `client.js` 不需要重新安装，也不用复制文件——链接指向的就是本目录。但 DSH 会缓存客户端快照，必要时重启 DSH Desktop 以确保载入新脚本。

```sh
node --check client.js
node --test
```

单元测试使用独立时钟和可观察数据源，不连接实际会话，不执行真实导航或页面刷新。建议在没有未保存工作的环境手动验证：

- 将阈值暂设为 1 分钟，打开长会话并滚离底部，最小化窗口约 90 秒。返回后检查 `sleep → wake → composer ready`、滚动锚点及草稿。重做一次并在隐藏前加未提交附件，确认记录为 `blocked`，附件保留。再分别验证后台运行和等待审批的情况。
- 右键一个未打开过的会话，检查摘要、Esc、权限与错误提示，确认左键仍按原逻辑打开。检查原生侧栏和皮肤转发的右键菜单，以及深浅主题下的可读性。
- 对比相同会话、相同滚动位置和同一版皮肤下的「关闭」与「轻休眠」。各轮记录隐藏前、休眠稳定后、唤醒后的**同一渲染进程私有工作集**和唤醒耗时，重复取中位数；不要把进程树总工作集、私有工作集或 DOM 节点数混为一谈。另测重载时需重新识别渲染进程。最后恢复原设置。

## 兼容性

按 DSH Desktop `0.3.0-rc.2` 的客户端接口核对过（0.2.2-rc.5 起可用），依赖 `conversation.composer.dock`、`settings.general.item`、`sidebar.workspaces.session.menu.item`、`shell.overlay` 与 `main` 这几个槽位，以及 `sessions` / `uiSession` / `conversation` / `layout` 客户端服务。0.3.0 给 list slot 的每项加了 `[data-slot-item]` 行根，本插件不依赖槽位出口的直接子元素，所以不受影响。DSH 升级后这些契约若变化，插件会退回“不动作”而不是报错：所有读取都包在 try/catch 里，失败即视为“状态不可用”。

## 许可

MIT，见 [LICENSE](LICENSE)。

