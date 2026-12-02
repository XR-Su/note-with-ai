# 配置 OneDrive 同步

客户端 ID 是 Microsoft 为应用注册分配的公开 UUID，标识“小日子”这个应用，不是用户的账户 ID、密码或 AI API 密钥。站点维护者配置一次后，每位用户直接登录自己的个人 Microsoft 账户，无需自行注册应用或填写 ID。

## 注册 Microsoft 应用

1. 在 [Microsoft Entra 管理中心](https://entra.microsoft.com/)打开 **App registrations / 应用注册 → New registration / 新注册**。若账户没有注册权限，需要在有应用注册权限的 Entra 租户中操作；租户用于管理应用，并不改变此应用仅接受个人账户登录的范围。
2. 输入应用名称，例如 `Little Days`。账户类型选择 **Personal Microsoft accounts only / 仅个人 Microsoft 账户**。
3. 回调平台选择 **Single-page application / 单页应用（SPA）**。填写完整回调地址，本地开发可以是 `http://localhost:5173/auth.html` 或 `http://127.0.0.1:5173/auth.html`；正式网站为 `https://你的域名/部署目录/auth.html`。主机名、端口与路径必须匹配实际访问来源。例如项目现有 Pages 地址对应 `https://xr-su.github.io/note-with-ai/auth.html`，请以实际部署地址为准。
4. 注册后，在 **Overview / 概述**复制 **Application (client) ID / 应用程序（客户端）ID**，即类似 `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` 的值。
5. 在 **API permissions / API 权限**添加 **Microsoft Graph → Delegated permissions / 委托权限 → Files.ReadWrite.AppFolder**。这是用户授权的应用文件夹读写权限；不需要申请整个 OneDrive 的文件读写权限。

此 SPA 使用 MSAL 授权码流程与 PKCE，不创建或填写 client secret。`auth.html` 是独立的 MSAL 5 redirect bridge 页面，不能用日记首页替代。支持账户类型、注册权限和 Graph delegated AppFolder 的真实授权仍需用目标账户核验。

## 给网站配置客户端 ID

推荐部署时配置公开环境变量 `VITE_MICROSOFT_CLIENT_ID`。本地可创建未跟踪的 `.env.local`：

```dotenv
VITE_MICROSOFT_CLIENT_ID=你的应用程序客户端ID
```

重启开发服务器使环境变量生效。Pages 工作流已读取仓库 Actions variable `MICROSOFT_CLIENT_ID` 并传入构建；在仓库 **Settings → Secrets and variables → Actions → Variables** 添加此变量后重新构建部署即可。它是公开配置，不需要作为 Secret 保存。

也可以在小日子的 **云端同步 → Microsoft 应用配置**中填写客户端 ID，保存到当前浏览器。该覆盖值优先于构建配置；正常部署中，由维护者配置构建变量即可，用户只需点击登录。

## 启用并验证同步

打开“云端同步”，点击“登录 OneDrive 并启用同步”，允许 Microsoft 登录弹窗，使用个人账户授权。有本地日记时，明确选择“合并本地日记并同步”或“只读取此账户云端日记”；未选择前不会上传本地日记。

第一次账户连接后自动同步；应用打开、恢复联网及修改日记时继续同步。修改后延迟 1.5 秒合并连续输入，打开期间每 30 秒检查云端，也可点击“立即同步”。已有云端数据的另一台设备登录同一账户后会自动读取日记与草稿。离线与登录失效时仍可本地写作；登录失效需要重新登录，不自动弹窗。页面关闭后不保证持续同步。

请以两台真实设备核验登录、权限、上传与下载，再检查离线修改、冲突处理、删除传播、恢复历史和账户切换。设备修改时间决定冲突胜者，设备时间偏差可能选错；旧版本保留 30 天。云端文件内容不是端到端加密，AI 密钥与 AI 设置不进入同步文件。

## 本地验证

```bash
npm test
npm run build
```

Postman CLI 1.73.0 的本地模拟服务不需要登录；在一个终端运行：

```bash
postman simulation run postman/simulations/onedrive-sync.sim.yaml --port 4511 --no-history --output ndjson
```

在另一个终端运行：

```bash
SIM_GRAPH_URL=http://127.0.0.1:4511/graph npm test -- src/onedrive.simulation.test.ts
```

模拟检查使用真实 HTTP 和合成日记，验证客户端双向同步、分页、下载不发送授权头，以及 401/429 后保留队列；它不证明真实 Microsoft 授权、权限或浏览器 CORS。普通 `npm test` 会跳过这个需要本地服务的测试。

桌面与手机宽度的同步弹窗已使用内置浏览器检查；[桌面截图](screenshots/onedrive-sync-desktop.jpg)与[手机截图](screenshots/onedrive-sync-mobile.jpg)只包含同步弹窗。尚未使用真实手机浏览器验证授权弹窗与文件传输。
