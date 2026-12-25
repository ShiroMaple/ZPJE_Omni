# Project Cairn Log

This file records substantive progress in reverse-chronological order — newest entry at the top, right below this line. Keep each entry short — summary and pointer only; conclusions settle into `cairn/<topic>.md`.

## 2026-12-25 · 修复致远 OA 12-18 升级后双票机制与预检抢票导致的 SSO 故障
- **根因**：12月18日晚 OA 升级将单票复用改为双票独立签发（`Ticket_A` / `Ticket_B`），且 QQ浏览器云端安全节点会提前 `GET` 预检抢票；23日线上临时热改禁止 `stage=login` 回源验票导致 100% `LOGIN_MISS`。
- **修复**：新增可测试模块 `lib/seeyon-sso.ts` 并重构 `app/api/sso/seeyon/route.ts` 为 **GET 轻量跳板页 + POST 核销签发（303 重定向）**，支持单/双票兼容、并发单飞与 60s 防重放墓碑；同步更新 `app/login-failed/page.tsx` 过期密钥提示文案。
- **验证**：新增 `tests/seeyon-sso.test.ts`（全量 15/15 单元测试通过），`tsc --noEmit` 与 `pnpm build` 通过；已纳管回 Git 并完成生产部署验收，用户实测从致远 OA 点击“建安万维”入口登录已恢复正常。
- **资产归档**：已编写当前生产版本（v2.1）完整技术说明文档 `docs/019_seeyon_oa_sso_architecture_and_spec.md`。
- 详见主题笔记：`cairn/seeyon_sso_dual_ticket_and_antiprefetch.md`。

## 2026-12-03 · 修复 /api/sso/launch 绕过 Proxy 导致报 403 的鉴权缺陷
- **根因**：`proxy.ts` 的 `config.matcher` 原先排除了整个 `api/sso` 前缀，导致 `/api/sso/launch` 请求未经过 Proxy 注入 `x-user-id`，接口内默认降级为 `guest`，对非全员可见应用直接返回 `403`。
- **修复与纵深防御**：
  - 将 `proxy.ts` 的排除规则精确收敛为 `api/sso/seeyon|api/sso/public-key`，正常放行 `/api/sso/launch`；
  - 在 `lib/sso.ts` 新增 `resolveLoginNameFromToken`，并在 `app/api/sso/launch/route.ts` 中直接读取 `token` Cookie 实时验签解析当前登录名，彻底摆脱对上游 `x-user-id` 请求头的依赖并防止头伪造。
- **验证**：`tests/sso.test.ts` 新增 `resolveLoginNameFromToken` 单元测试（8/8 通过），`tsc --noEmit` 与 `pnpm build` 均通过。

## 2026-12-03 · 同域 SSO 升级 RS256 非对称公钥验签与应用级 Cookie 开关
- **RS256 非对称签名与公钥发布**：新增 `lib/jwt.ts`、`app/.well-known/jwks.json/route.ts` 与 `app/api/sso/public-key/route.ts`，全面替代旧 HS256 共享密钥。
- **OA Ticket Host-Only 隔离**：将致远 OA `ticket` 从共享 `.izpje.com` JWT 剥离至仅限门户可读的 Host-Only HttpOnly Cookie `omni_oa_ticket`，登出接口优先消费该 Cookie 通知 OA `logoutNotify`。
- **应用级 SSO 开关与实时跳转网关**：`App` 模型新增 `ssoEnabled`（默认 `false`），管理后台增设表单开关与列表标签；新增 `/api/sso/launch?appId=...` 在跳转前实时校验 RBAC 权限并刷新 `token` 的 `aud` 白名单。
- **接入模板与文档**：升级 `docs/child-app-middleware-template.ts`，新增密钥生成脚本 `scripts/generate_jwt_keys.ts`、接入指南 `docs/018_same_domain_rs256_sso_guide.md` 与离线单元测试 `tests/jwt.test.ts`、`tests/sso.test.ts`。
- **生产部署与验收**：已推送至 GitHub 并通过 SSH 部署至生产 `/var/www/Omni`，完成独立 RS256 密钥生成、`prisma db push`、线上 7/7 测试、生产构建及 `pm2 restart Omni --update-env`；首页、`/.well-known/jwks.json` 与 `/api/sso/public-key` 均验证返回 `HTTP 200`。
- 详见主题笔记：`cairn/same_domain_rs256_sso.md`。

## 2026-08-21 · 应用卡片副标题扩展、慢速柔和呼吸绿点、部门标签内嵌与精炼底部
- **慢速柔和呼吸绿点**：在 `globals.css` 中引入 `@keyframes softBreath`（3.5s 柔和周期，微发光平滑渐变，无频闪），完全替代原先的快速脉冲/扩散效果。
- **部门标签紧随 Logo**：顶部左侧统一采用 `[ 44x44px 渐变图标 ]` + `[ 部门描边胶囊标签 ]` 并排布局，横向紧凑，释放卡片纵向空间。
- **扩展副标题（Subtitle）属性**：
  - 数据模型与 API：在 `App` 数据模型中增加 `subtitle String?` 字段，同步更新 `db push` 与管理后台创建/编辑表单。
  - 卡片呈现：副标题紧跟在主标题下方以高亮亮橘色（`text-zpje-accent`）呈现场景定位或英文简称。
- **底部空间精净化**：移除非维护状态下的“数字化系统”占位文本，右对齐加粗“访问 →”，纵向空间更开阔聚焦。
- 代码推送到 GitHub，自动化部署生产服务器并完成 MySQL schema 同步（`prisma db push`）、Next.js 重新打包与 PM2 重启。

## 2026-08-20 · 前台应用卡片现代轻量极简重构与角落弥散径向渐变（Radial Ambient Glow）
- **角落弥散径向渐变（Radial Ambient Glow）**：卡片主体保持纯净底色（亮/暗模式自适应），右上角（`circle at 100% 0%`）隐约透出系统专属主题色光晕（默认 7%~12%），Hover 状态平滑增强（14%~24%）并产生对应主题色的环境漫反射投影（`0 12px 24px -6px rgba(theme-rgb, 0.2)`）。
- **顶部排版升级**：
  - 左侧：44×44px 渐变浅底圆角 Duotone 图标（`linear-gradient` 微渐变浅色背景 + 主题色高质感图标）。
  - 右侧：运行状态精简化（正常运行仅保留呼吸微绿点，异常/维护才展示文字药丸），收藏 ⭐ 按钮支持默认低透明度灰色与高亮金黄切换。
- **中部信息聚焦**：
  - 部门标签升级为轻量描边微胶囊（Tag）位于标题上方。
  - 应用标题 16px 加粗并配置 `line-clamp-2` 防超长截断，搭配精炼应用描述。
- **底部触发器精简化**：
  - 移除冗余“进入系统”文字，精简为主题色“访问 →”并在 Hover 时附带微移动动效。
- 代码推送到 GitHub，自动化部署生产服务器并编译验证通过。

## 2026-08-20 · 管理后台深海蓝风格统一、Header 四段式重构与审计表格全高自适应
- **侧边栏统一深海蓝**：管理后台全面采用前台深蓝底色（`bg-zpje-brand` / `#004085`），统一企业 Logo（`建安万维` + `Omni 管理后台`），底部常驻“系统运行正常”呼吸灯与收起侧边栏控制器。
- **Header 四段式布局**：标准化为 `[返回门户前台] -> [明暗切换] -> [绿点+姓名+Popover] -> [退出登录]`。
- **审计表格全高视口自适应与底部分页置底固定**：卡片采用 `flex-1 min-h-0 overflow-hidden`，表头 Sticky 置顶，仅 `tbody` 内部滚动，底部分页栏与每页条数下拉在任何缩放（100%/80%）及分辨率下始终可见。
- **数据呈现与审计功能大升级**：
  - User-Agent 智能语义化解析（OS 图标标签 + 浏览器图标标签，悬浮查看原始完整 UA）。
  - 访客身份分级（`guest` 浅灰弱化胶囊，正式员工彩色头像微标，并支持“全部/仅员工/仅访客”快速过滤）。
  - 访问时间与 IP 等宽字体（`font-mono tabular-nums`）对齐。
  - 顶部集成综合 Toolbar：支持关键词搜索、目标应用下拉筛选、时间跨度快捷切换、一键导出 UTF-8 BOM CSV 与即时刷新。
- 代码已推送到 GitHub 并自动部署至生产服务器，构建成功且 PM2 正常在线。

## 2026-08-20 · 管理后台侧边栏固定、入口迁移与统计翻页控件恢复
- 优化管理后台布局为 `h-screen overflow-hidden`，侧边栏高度独立固定不随工作区滚动。
- “返回门户前台”入口迁移至页面顶部右上角明暗切换按钮左侧。
- 完整恢复“访问与审计统计”标签页下子系统访问统计（时间跨度与翻页）和系统审计日志（关键词搜索、操作类型下拉与翻页）的筛选与分页控件。
- 自动化部署并同步至生产服务器，构建并通过验证（PM2 online）。

## 2026-08-20 · 生产服务器部署完成
- 代码同步并推送到 GitHub 远程仓库 `ShiroMaple/ZPJE_Omni`。
- 生产服务器（192.168.103.191）完成代码同步、Prisma 客户端重新生成、角色表迁移与预置数据同步、生产环境打包构建（`pnpm build`）与 PM2 服务平滑重启（`pm2 restart Omni`）。
- 生产环境服务状态已验证（HTTP 200 OK，Ready in 218ms）。

## 2026-08-20 · 角色权限体系解耦与 Master-Detail 角色中心重构
- 彻底解耦后台管理特权（`Member.adminType`）与业务访问角色（`roles` / `member_roles`），清洗废弃角色字典。
- 业务角色管理重构为 Master-Detail 左右分栏工作台，支持管理员编辑业务角色的 key、name、description 与安全删除角色。
- 支持按致远 OA 部门快速穿梭批量加人与单人移除，各处人数与状态实时响应。
- 应用编辑弹窗升级为 Radio 显式授权与多层级部门折叠树（带搜索与父子级联全选）。
- 详见主题笔记：`cairn/rbac_decoupling_and_master_detail_center.md` 与交接文档 `docs/017_master_detail_role_center_and_tree_permissions.md`。

## 2026-08-20 · 环境依赖与子代理鉴权准则沉淀

- 确认并复盘本地 Docker MySQL 依赖中断与浏览器子代理无法获取 OA SSO 管理权限的问题。
- 确立环境依赖即时提示原则与强鉴权页面测试规范，避免静默重试。
- 详见主题笔记：`cairn/local_dev_and_subagent_testing_reflex.md`。

## 2026-08-20 · Project Cairn 初始化

- 初始化 Project Cairn 知识结构与规范配置。
- 迁移策略: `start_fresh`，语言: `zh`。
- 详见 `AGENTS.md`、`.cairn/config.yaml`。
