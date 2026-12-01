# OneDrive 日记同步：可行性与已确认设计

核查日期：2026-12-01。状态：产品选择已由用户确认；应用尚未实现同步，也未使用真实账户验证。本文描述待实现方案，不改变现有 README 与日记设计文档所描述的运行行为。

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

## 推荐实施结构

保留本地优先写作：先保存本地变更与待同步状态，再传输云端；上传失败不回滚正文，云端读取失败不清空本地记录。现有本地保存失败保护继续有效，界面应区分本地保存与云端同步是否成功。

使用独立模块封装 MSAL 登录与 Graph 文件访问，同步合并逻辑与界面分离。Microsoft 应用的公开 client ID 可以进入前端配置，client secret 不可进入前端；登录令牌交给 MSAL 管理，不进入日记、备份或同步文件。首版保持 AI 设置在本机，尤其日记记忆默认关闭，不因云端接入扩大 AI 请求范围。

实现时优先评估“每次修改写入具有唯一 ID 的变更文件”，避免两台设备共同覆盖一个完整 JSON 文件。变更 ID 在首次本地保存时确定，重试复用同一 ID；同设备每次编辑产生新的变更。远端文件需有明确版本、日记身份、修改时间、变更 ID 及编辑或删除类型，所有读取结果均需验证。第一版可分页读取应用文件夹并合并，暂不依赖 delta。文件数量和扫描开销需在原型中评估；若改用共享快照，必须先证明条件写入流程可以防止并发丢失。

合并按日记身份处理：daily 以现有本地日历日期识别同一篇，memory 以独立记录 ID 识别。先比较修改时间，相同时间按变更 ID 的固定字典顺序决定胜者，确保各设备结果一致。设备时钟偏差仍可能使旧内容胜出，恢复历史不能替代可靠排序。恢复历史内容应产生新的编辑，避免恢复操作被原来的旧时间戳立即压回。

清理历史时必须保留每篇当前获胜的内容或删除标记；30 天只限制非当前版本内容的恢复期限。历史清理失败不得阻止继续记录或错误删除当前版本。用户直接在 OneDrive 删除或破坏文件不等同于应用内删除；应提示云端异常并保留本地内容。

账户隔离覆盖本地记录、待同步变更与同步状态。首次连接显示本地与云端内容情况，再由用户选择是否合并；切换账户时先隔离原账户数据，不能把其待上传队列转交新账户。

以上为实现方向，文件布局与并发流程需通过原型验证后定稿。

## 与现有存储的关系

`src/types.ts` 的完整 Entry 可以作为同步内容单位。现有备份导入按 ID 与 daily 日期去重，遇到已有记录直接跳过，不能用于同步更新。`updatedAt` 目前来自设备时间，只用于本地更新与排序；尚无同步基准、版本信息或删除标记。

删除现在直接移除本地数组元素。同步必须能区分“没有这篇日记”和“明确删除了这篇日记”，否则旧设备会重新上传已删除记录。daily 每个本地日历日期最多一篇，因此同日不同 UUID 也需要冲突规则。

现有损坏存储保护、空间不足时保留内存内容、同来源单写标签页保护、手动备份与 AI 隐私边界仍是设计约束。云端内容也必须经过校验。

## 实施前的验证项

- Microsoft 应用注册能否在开发者现有账户下完成，个人账户支持与正式 SPA redirect URI 配置。
- 远端文件布局、版本与迁移、重复上传幂等性、并发写入保护、同步状态持久化、文件扫描与历史清理开销。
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

实现后按仓库要求运行 Vitest 与 TypeScript/生产构建；真实 Microsoft 授权、OneDrive 请求及手机验证单独报告，不使用 Playwright 或 Superpowers。本次仅修改设计文档，未运行代码测试或真实授权请求。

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
