# 排障

本页只保留可复用的维护者诊断入口。产品契约见 [`AGENTS.md`](../AGENTS.md) 和
[`storage.md`](storage.md)；验证要求见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

## 先这样查

1. 先确认是哪一层失败：构建、浏览器、采集、存储、Provider、CLI。
2. 读取原始 error code / 日志，再检查对应 owner；不要先加 fallback 或放宽校验。
3. 修复后走同一真实路径 read-back，不能只凭“命令没报错”宣布完成。

## 常见问题

| 现象 | 优先检查 |
| --- | --- |
| `npm ci` 失败 | Node/npm 与 lockfile 是否匹配。 |
| Vitest 不退出 | 未释放的 timer、listener 或 React root；超时不是 PASS。 |
| OAuth Connect 无响应 | 分别检查授权入口、回调和 token exchange；Notion 默认连接另见下方诊断。 |
| Notion schema / managed section 异常 | 不要新增重复字段或把读取失败当作“未找到”；按真实不兼容或远端失败处理。 |
| ChatGPT Advanced 失败 | 查看 `chatgpt_api_*` 错误码及 HTTP 状态：先确认登录、正式会话和连接；分页中断后旧页可能已保存。结构不确定时按 partial-safe 处理，不静默回退 DOM；采集规则见 [`collectors.md`](collectors.md#chatgpt-手动采集)。 |
| 正文已保存但图片缺失 | 检查图片设置、resolver、anti-hotlink 与 warning；图片失败不改变正文成功状态。 |
| Video 字幕未保存 | 检查播放器身份与轨道、请求响应和 `subtitleStatus`；不能将未就绪误判为关闭。升级前已打开的页面先刷新；采集契约见 [collectors.md](collectors.md#视频字幕)。 |
| Markdown 同步路径冲突 | 确认旧笔记身份、当前目录和目标文件归属；不要通过放宽归属校验强制覆盖。见 [storage.md](storage.md#markdown-同步与迁移)。 |
| `syncnos doctor` 报错 | 按 `error.code` 检查 installation health、浏览器在线状态、权限或版本；不要猜。 |
| 评论无法定位 | 检查 `resolveCommentAnchor()` reason、候选 root 和 exact quote；不要增加模糊高亮。 |
| 公式错位、重复或缺字 | 按 [`Markdown 与公式渲染`](markdown-rendering.md#排障与验证) 检查样式 root、隐藏 MathML 与扩展字体请求。 |
| Zen 本地测试 | 用 `npm run dev:zen` / `npm run build:zen`；unsigned XPI 只用于测试 Profile。 |

## Notion 连接与目标

- 默认 OAuth：区分 Worker 预检、Notion 授权、官网回调和 token exchange 失败。
  回调页仅表示收到回调，以扩展连接状态为准；不要放宽 state 或 redirect 校验。
- 手动连接：直接验证 Notion API 的内部集成身份，不经过 Worker。
  网络超时、令牌无效、权限不足和服务异常分别处理；已连接不等于目标页有写入权限。
- 目标页搜索为空不等于没有权限。通过已授权页面链接直接读取确认；
  数据库保存前校验资源类型、访问权限及目标页归属，不使用视图 ID。
  最后通过真实同步和远端读取验收，不能只检查本地配置。

用户操作见 [Notion 帮助](../website/content/docs/zh/sync/notion.md)。

## 消息生命周期

- content → background：receiver 必须早于异步初始化注册。
- background → content：content receiver 先注册，需要 locale 的 handler 自己等待 readiness。
- 导航窗口期的 missing receiver 与已建立 port 的关闭是不同故障。
- Runtime API 在发送前选定唯一通道；写请求超时不自动重放。
- 列表首次读取与后续筛选读取分别受 generation 约束；旧请求失效不能阻塞最新读取的完成。
- CLI Native Host 不可达时，检查实际浏览器注册路径与扩展 ID。连接失败由浏览器 alarm
  唤醒并退避重连；旧 Port 的异步失败不得断开新 Port，权限读取失败不等于权限已撤销。
  Hello 成功响应必须晚于本机 IPC 启动；握手超时会关闭该 Port 并重新连接。
- Extension reload / update 后，后台会主动向现有 HTTP(S) 标签页注入当前 content bundle；
  missing receiver 重试只是兜底，不应作为唯一恢复入口。
- 页面内长期 UI 与 listener 必须归属同一个 content-script lifecycle：新 generation 先通知旧
  generation teardown，再接管页面；不得跨 generation 复用旧 DOM 上的 callback / panel API。
- Extension reload 后的旧 content script 属于旧生命周期，应按 invalidated context 处理。

真实浏览器权限、签名和用户手势不能靠 Profile 修改或自动化绕过后当作 release evidence。
