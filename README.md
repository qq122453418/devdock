# DevDock

Windows 本地 PHP + MySQL + Nginx + Redis 集成环境管理工具。

支持多版本运行时管理、多站点与 HTTPS、MySQL 图形化管理、站点开发同步、接口调试与文档，并提供本地 CLI 与 MCP 接入。

## 快速开始

1. 从 Release 下载：图形界面 `DevDock-<version>-gui-win-x64.zip`；命令行工具 `DevDock-CLI-<version>-win-x64.zip`。完整包（主程序 + CLI）超过 Gitee 单附件 100MB 限制，未上传，需要两者请分别下载。
2. 解压后把目录放到有写权限的位置，双击 `DevDock.exe`。首次会在同级创建 `DevDock-Data/` 存放运行时、配置、站点与日志；放在 U 盘即为便携版。首次启动会显示带进度的解压画面，完成后缓存到本机，后续启动直接打开。
3. 在界面里下载或导入 Nginx / PHP / MySQL / Redis。应用不内置运行时，首次需要联网。
4. 点顶栏「启动全部」，或在各服务行里单独启动。

产物未签名，首次运行可能触发 SmartScreen，选择「更多信息 → 仍要运行」即可。

## 功能

- 运行时：Nginx / PHP / MySQL / Redis / MongoDB 多版本下载、导入、启停、删除；PHP / MySQL / Redis / MongoDB 支持多版本同时运行
- 端口占用：启动失败时显示占用进程名与 PID，可二次确认结束进程；Nginx 以外的服务可直接改端口后重试（Nginx 固定 80，系统关键进程不允许结束）
- 在线版本：从官方源获取最新版本，也可输入版本号或导入本地 zip；结果缓存，重启后不用重新获取
- 站点：多站点、独立 PHP 版本、项目目录与网站子目录分离（如 ThinkPHP / Laravel 的 `public/`）、自定义 index、伪静态与额外 Nginx 配置、HTTPS（mkcert 受信任证书或 openssl 自签）、hosts 写入与恢复、项目信息
- Node.js：多版本下载 / 切换 / 删除、`bin/node` 全局命令、npm 镜像一键切换（写入 `%USERPROFILE%\.npmrc`）；站点可记录 Node 版本
- MySQL：root 密码、账号授权、库表浏览、SQL 执行、导入导出、错误日志与慢查询
- MongoDB：库 / 集合浏览、文档预览与 JSON 条件查询（默认无认证）
- PostgreSQL：EDB 官方 Windows 包在线版本目录与多版本下载 / 导入、端口分配、首次自动 initdb、启停与日志；每版本可配置 `max_connections` / `shared_buffers` 等参数（写入 postgresql.conf）；面板可浏览数据库与 public 表、执行 SQL、新建 / 删除数据库（本机 trust 认证）
- 开发同步：BrowserSync 监听站点项目目录自动刷新，可配置端口、访问路径与局域网
- 站点任务：站点级定时任务（应用内 cron，仅 DevDock 运行时执行）与队列常驻进程，可用站点 PHP 版本的 `php.exe` 或绑定 Node 版本的 `node.exe` 执行，支持随应用启动、崩溃重启、日志查看；通用命令可存进脚本库，任务引用脚本后执行时读取脚本最新命令（也可只覆盖当前任务的参数，不改脚本本身），脚本或被引用关系变更后引用它的队列自动重启，被引用的脚本禁止删除；计划可语义化选择（每分钟 / 每小时 / 每天 / 每周 / 每月等）
- 全局任务：不依赖站点的定时任务与队列常驻进程，每条任务必须填执行目录（绝对路径、目录需存在，启动前再校验一次），用默认 PHP 的 `php.exe` 或默认 Node 的 `node.exe` 执行；与站点任务共用脚本库、日志查看、崩溃重启与自启能力，日志写 `logs/global-tasks`
- 接口调试：集合 / 目录 / 请求三级管理，支持拖动排序、跨目录移动与一键克隆；环境与全局变量、Cookie、主进程发请求（避开 CORS 与自签证书限制）、断言与变量提取、前置 / 后置脚本、集合批量运行、cURL 与 OpenAPI / Swagger 导入；脚本与请求体使用 Monaco 编辑器，带语法高亮、错误提示与 DevDock 脚本 API 补全；请求说明与示例可直接渲染成接口文档并导出 Markdown
- 接口 Mock：基于集合里请求的示例响应起本地 Mock 服务，调用方把 `baseURL` 指向 Mock 端口即可联调；支持 `{id}` / `:id` 路径参数、`__status` / `__delay` / `__example` 覆盖、CORS 与命中日志，CLI / MCP 可启停
- 本地邮件：一键下载 Mailpit，SMTP 收信 + Web 查看界面；PHP 项目把邮件服务器指向 `127.0.0.1:1025` 即可调试发信，端口可改
- 配置：PHP / MySQL / Redis 按版本配置并生成 ini / my.ini / redis.conf / mongod.conf，手改内容保留；PHP 扩展支持从 PECL 一键安装 redis / igbinary / imagick / xdebug（自动匹配 PHP 版本与 NTS x64 构建）；各服务参数面板可改基端口（自动分配起点，改后重排端口并按需重启），版本列表可直接改单个版本的端口
- 全局命令：把 `php` / `mysql` / `node` / `composer` 加入当前用户 PATH，切换默认版本自动跟随；Composer 可在设置里一键安装 / 升级 / 卸载，优先跟随终端 PATH 中的 PHP
- 桌面：托盘、关闭到托盘、开机自启、深浅主题、单实例、残留服务接管
- 更新提示：启动时检查 Gitee 最新版本，有新版本时在版本号旁显示提示，点击打开发布页
- 命令行与 AI：本地控制服务、CLI、MCP 接入、内置 AI 助手（应用内聊天操作）

## 命令行（CLI）

界面与 CLI 共用同一套命令内核：应用运行时在本机 `127.0.0.1` 开控制服务（默认端口 3210，可在设置中修改；被占用时回退随机端口），CLI 通过 `POST /rpc` 调用。

```bash
devdock status
devdock service start redis --wait
devdock version list php
devdock version install redis 8.10.3
devdock job list
devdock site create --name blog --domain blog.local --root D:\www\blog --php 8.3.37
devdock task list
devdock task add --site blog --kind cron --name 每分钟调度 --command "artisan schedule:run" --cron "* * * * *"
devdock gtask add --kind cron --name 清理日志 --command "cleanup.js" --cwd D:\code\tools --cron "0 3 * * *"
devdock task log 每分钟调度
devdock db query "SELECT VERSION()"
devdock api send 登录 --env 开发 --var username=demo
devdock api run 用户中心 --env 开发
devdock api docs 用户中心 --out docs\api.md
devdock api import-openapi D:\api\openapi.json
devdock commands --json
```

- 非 TTY 或加 `--json` 时，stdout 只输出 JSON 信封
- `--dry-run` 只校验；`--confirm <目标>` 用于删除版本、站点、数据库等危险操作；`--no-start` 禁止自动拉起应用
- 安装、导入、导出返回 `jobId`，默认等待并显示进度，`--no-wait` 可立即返回
- 发布版 CLI 是独立的 `cli/devdock.exe`，与主程序放同一目录即可

## AI 接入（MCP）

顶栏「AI 接入」为每个客户端发 token（只读 / 标准 / 完全信任），明文只在创建时用弹窗显示一次，磁盘只存哈希；标准档 token 可单独开启 30 分钟 / 直到重启信任，只影响该 token。

- MCP 端点：`http://127.0.0.1:3210/mcp`（端口可在「AI 接入」页修改，被占用时回退随机端口），请求头 `Authorization: Bearer <token>`，页面可一键复制客户端配置
- 标准档调用危险操作时，DevDock 会自动从托盘 / 最小化状态唤起窗口并弹出授权框，同时发送系统通知；可选「允许一次」「允许 30 分钟」「拒绝」
- 只提供命令注册表生成的 tools 与状态 / 日志 / 站点任务资源，不提供通用 shell
- 站点任务工具（`task_list` / `task_get` / `task_save` / `task_run` 等）带字段说明与 cron 示例；标准档可新建与运行任务，删除任务仍需在窗口确认
- 全局任务工具（`globalTask_list` / `globalTask_save` / `globalTask_run` 等）行为同上，`cwd` 必填
- 脚本库工具（`script_list` / `script_save` / `script_remove`）与任务引用同一套脚本；被任务引用的脚本删除会被拒绝
- 接口调试工具（`api_list` / `api_get` / `api_send` / `api_run` / `api_docs` 等）由 `api:read` / `api:write` 控制；发请求需要 `api:write`，`devdock://apis` 资源可读取集合与环境（secret 变量脱敏）
- 只支持 stdio 的客户端用 `devdock mcp --token <token>` 转接（也可设 `DEVDOCK_TOKEN`）
- 客户端支持 HTTP MCP 时不需要 CLI

## 内置 AI 助手

顶栏「AI 助手」打开右侧常驻抽屉（与主界面并排），直接用中文描述要做什么，助手会调用 DevDock 命令完成操作。

- 模型自备：点抽屉右上角「设置」填 OpenAI 兼容端点与 API Key（内置 DeepSeek / 通义千问 / 智谱 / Ollama 预设，也可自定义 Base URL 与模型）；配置与密钥保存在本机 `config/ai-agent.json`，界面不回显密钥；未配置时只提示不联网
- 工具集来自命令注册表的标准档（与「AI 接入」标准档 token 相同，不含 `db:write`、没有 shell / exec），每次调用写入 `logs/control.log`（`source: agent`）
- 删除站点 / 任务、卸载 Mailpit 等危险操作会弹出授权框，可选「允许一次」「允许 30 分钟」「拒绝」，不能在对话里自助提权
- 消息流里每个工具调用显示为可展开卡片（命令、脱敏参数、耗时、成功 / 失败）；助手回答按 Markdown 渲染（标题、列表、表格、代码块、链接等）；运行中可随时「停止」，「清空」重开会话

## 数据目录

默认 `%APPDATA%\DevDock`；便携版放在 exe 同级 `DevDock-Data`；可用环境变量 `DEVDOCK_HOME` 覆盖。

```
runtime/<服务>/<版本>/   解压后的运行时
config/                  设置、生成的配置、控制服务 token、AI 助手模型端点（ai-agent.json）
www/                     默认站点目录（新建站点未填项目目录时使用）
data/mysql、data/redis、data/mongodb   数据库、Redis 与 MongoDB 数据
data/tasks/              站点任务与全局任务的 pid 记录
data/api-client/         接口集合、环境、历史与 Cookie（独立于 settings.json）
logs/                    服务日志、命令审计、站点任务日志（logs/site-tasks）、全局任务日志（logs/global-tasks）
```
