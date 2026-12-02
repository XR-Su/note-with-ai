# OneDrive 日记同步：可行性与已确认设计

核查日期：2026-12-01。状态：已按确认的产品选择实现同步，单元/界面测试与本地 HTTP 模拟已验证；尚未用真实 Microsoft 账户验证登录、授权和跨域文件传输。部署配置见 [OneDrive 配置说明](onedrive-setup.md)。

## 可行性

现有 React/Vite 静态应用可以通过 Microsoft 登录与 Microsoft Graph 访问个人 OneDrive。登录可使用 MSAL Browser 的授权码流程与 PKCE，不需要为登录新增后端，也不能在 SPA 中放置 client secret。需要注册 Microsoft 应用、选择个人账户，并配置开发与正式网站的 SPA redirect URI。

优先评估 delegated `Files.ReadWrite.AppFolder`，通过 `GET /me/drive/special/approot` 访问应用文件夹，避免申请整个网盘的读写权限。该权限支持个人账户授权，但官方权限参考目前仍将 delegated 权限标注为 Preview。

应用文件夹中的内容可被用户查看、编辑、替换或删除，也可能被具有更广权限的其他应用访问。普通文件内容并非端到端加密；OneDrive 服务端加密与应用上传前加密是不同能力。

SPA refresh token 的生命周期为 24 小时，轮换不会延长最初的截止时间；MSAL 可以尝试静默获取令牌，但仍需要处理重新登录、权限撤销和浏览器登录限制。本轮未进行真实浏览器的 Graph CORS、登录或上传验证。

## 已确认的产品选择

- 目标是跨设备自动同步，允许离线写作后联网同步，而非仅上传备份。
- 第一版只支持个人 Microsoft / OneDrive 账户。
- 同步完整日记：原文对话、英文结果、标题、归档总结和未发送草稿。
- AI 密钥与 AI 设置由各设备独立配置，不随日记同步；同步本身不触发付费 AI 请求。
- 内容冲突按设备记录的修改时间自动选择较晚版本，相同时间用固定规则裁决；同一天在不同设备新建的 daily 记录也按此规则选择一篇。设备时间不准可能选错；被覆盖内容保留为可恢复历史。
- 删除也视为一次修改，与编辑按时间比较。更晚的编辑可恢复日记，更晚的删除会移除日记；旧设备仅持有旧副本时不会恢复已删除日记。
- 不同 OneDrive 账户的日记分别保存；首次连接时由用户明确选择是否把已有本地日记并入该账户。
- 第一版接受在 OneDrive 应用文件夹中存储普通文件内容，不要求上传前端到端加密。
- 打开应用、恢复联网及修改日记后自动同步；页面打开期间定期检查云端更新，提供“立即同步”。修改后采用短延迟合并连续输入，具体间隔在实现时确定。
- 登录失效或同步失败时仍可本地写作，显示待同步状态并提供重新登录与手动重试。关闭网页后不保证持续同步。
- 被覆盖及被删除的日记内容保留 30 天供恢复，之后清理；当前有效日记不受此期限影响。删除标记继续保留，防止长期离线设备重新上传旧记录。

## 实施结构

保留本地优先写作：先保存本地变更与待同步状态，再传输云端；上传失败不回滚正文，云端读取失败不清空本地记录。现有本地保存失败保护继续有效，界面应区分本地保存与云端同步是否成功。

使用独立模块封装 MSAL 登录与 Graph 文件访问，同步合并逻辑与界面分离。Microsoft 应用的公开 client ID 可以进入前端配置，client secret 不可进入前端；登录令牌交给 MSAL 管理，不进入日记、备份或同步文件。首版保持 AI 设置在本机，尤其日记记忆默认关闭，不因云端接入扩大 AI 请求范围。

每次修改使用具有唯一 ID 的变更文件，避免两台设备共同覆盖一个完整 JSON 文件。重试复用原有 ID 与内容；连续 2 秒内尚未上传或进入请求的草稿/标题输入可以合并为一个新的待上传版本，对话内容修改不会被此规则合并。远端文件有明确版本、日记身份、修改时间、变更 ID 及编辑或删除类型，所有读取结果均经过字段校验与白名单投影。文件列表分页读取，已验证且 eTag 未变的文件复用本地内容；文件变化后重新读取并检查同一变更 ID 的内容是否被替换。第一版不依赖 delta，也不依赖简单 PUT 的 If-Match 行为。

浏览器下载采用 Microsoft 文档规定的方式：先获取 driveItem 的 `@microsoft.graph.downloadUrl`，再不携带 Graph Authorization 头或浏览器凭据读取临时下载地址，避免 `/content` 重定向与预检冲突。登录 SDK 按需加载，并通过独立 `auth.html` redirect bridge 返回登录结果。

已连接账户的日记与队列以 `little-days.sync.v1` 为权威存储，账号数据、独立本地日记与变更在一个存储项中保存；`little-days.entries.v1` 保留当前可见日记副本。刷新优先读取账户存储，避免两个写入间中断造成账户混用。保存队列失败时暂停上传，保留页面内容并提示备份；localStorage 配额仍可能限制记录与历史规模，未做大量长期数据压测。

合并按日记身份处理：daily 以现有本地日历日期识别同一篇，memory 以独立记录 ID 识别。先比较修改时间，相同时间按变更 ID 的固定字典顺序决定胜者，确保各设备结果一致。设备时钟偏差仍可能使旧内容胜出，恢复历史不能替代可靠排序。恢复历史内容应产生新的编辑，避免恢复操作被原来的旧时间戳立即压回。

清理历史时必须保留每篇当前获胜的内容或删除标记；30 天只限制非当前版本内容的恢复期限。历史清理失败不得阻止继续记录或错误删除当前版本。用户直接在 OneDrive 删除或破坏文件不等同于应用内删除；应提示云端异常并保留本地内容。

账户隔离覆盖本地记录、待同步变更与同步状态。首次连接显示目标账户与已有独立本地日记的数量，由用户选择是否合并，再读取云端并按确认的规则合并；切换账户时先隔离原账户数据，不能把其待上传队列转交新账户。

自动同步在首次连接和打开应用后触发，输入修改延迟 1.5 秒，页面打开时每 30 秒检查，并监听恢复联网和页面重新可见。正在运行 AI 请求或编辑回答时暂缓应用远端变更，防止把 AI 结果写到被云端替换的对话；不触发额外 AI 请求。网络调用有 20 秒期限，401/403 要求用户重新登录，429 尊重 Retry-After，其他失败保留队列并允许重试。

## 与现有存储的关系

`src/types.ts` 的完整 Entry 是同步内容单位。备份导入仍按 ID 与 daily 日期去重，遇到已有记录直接跳过；同步合并使用独立变更列表，不复用备份导入逻辑。`updatedAt` 来自设备时间，用于本地排序与同步修改顺序；变更记录额外包含版本、身份与删除类型。

删除会移除当前可见日记，同时为已连接账户写入独立删除标记，区别“没有这篇日记”和“明确删除了这篇日记”。daily 每个本地日历日期最多一篇，同日不同 UUID 也适用修改时间冲突规则。

现有损坏存储保护、空间不足时保留内存内容、同来源单写标签页保护、手动备份与 AI 隐私边界仍是设计约束。云端内容也必须经过校验。

## 仍需真实环境验证

- Microsoft 应用注册能否在开发者现有账户下完成，个人账户支持与正式 SPA redirect URI 配置。
- 真实 OneDrive 文件列表一致性、同时上传、文件扫描与历史清理开销，以及大量历史版本下的浏览器存储配额。
- 简单 `PUT .../content` 文档没有明示 If-Match 支持，不能假定它会按 ETag 拒绝覆盖。upload session 与删除接口有明确的条件请求文档，但仍需验证最终选定的完整写入流程。
- delta 接口的权限表没有列出 AppFolder；尚未验证最小权限下可用性，第一版不应依赖这一假设。
- 个人账户实际登录、最小权限授权、跨域上传与手机浏览器兼容性。

## 验收场景

- 电脑保存后，手机获取完整日记与草稿；AI 密钥和设置不进入云端文件。
- 两台设备离线修改同一篇或分别新建同一天日记，恢复联网后选择同一获胜版本，旧版本在恢复期限内可取回。
- 删除与编辑按修改时间比较，长期离线设备的旧副本不会恢复已删除记录。
- 上传中断、重复重试、登录失效、远端损坏及本地空间不足时，原文仍保留并显示准确状态。
- 首次合并遵循确认的冲突规则；账户切换不串用日记或上传队列。
- 清理超过 30 天的历史不会删除当前日记或删除标记。

Vitest 验证本地合并、同日记录冲突、删除和编辑排序、历史期限、队列失败与账户隔离；本地 Postman Simulation 使用真实 HTTP 验证双设备状态、分页、下载不携带登录凭据、401/429 和恢复上传。普通测试命令会跳过需要启动本地服务的 HTTP 测试。桌面与 390px 手机宽度弹窗通过内置浏览器的原生操作与截图检查，不使用 Playwright 或 Superpowers。尚未进行真实授权、OneDrive 传输或真实手机浏览器验证。

## 官方资料

- [MSAL Browser](https://learn.microsoft.com/en-us/entra/msal/javascript/browser/about-msal-browser)
- [Authorization code flow 与 SPA PKCE/CORS](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)
- [注册 Microsoft 应用](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app)
- [Files.ReadWrite.AppFolder 权限](https://learn.microsoft.com/en-us/graph/permissions-reference#filesreadwriteappfolder)
- [OneDrive 应用文件夹](https://learn.microsoft.com/en-us/graph/onedrive-sharepoint-appfolder)
- [特殊文件夹接口](https://learn.microsoft.com/en-us/graph/api/drive-get-specialfolder?view=graph-rest-1.0)
- [Refresh token 生命周期](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens)
- [上传文件内容](https://learn.microsoft.com/en-us/graph/api/driveitem-put-content?view=graph-rest-1.0)
- [创建 upload session](https://learn.microsoft.com/en-us/graph/api/driveitem-createuploadsession?view=graph-rest-1.0)
- [删除文件](https://learn.microsoft.com/en-us/graph/api/driveitem-delete?view=graph-rest-1.0)
- [Delta 接口](https://learn.microsoft.com/en-us/graph/api/driveitem-delta?view=graph-rest-1.0)

- [JavaScript 应用下载文件与 CORS](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content?view=graph-rest-1.0)
