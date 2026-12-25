---
type: project_topic
status: active
summary: "致远 OA 2026-12-18 升级双票变更根因分析、QQ浏览器预检抢票踩坑及 GET 跳板转 POST 核销架构决策"
tags: [sso, seeyon, dual-ticket, anti-prefetch, troubleshooting]
contains: [lesson, decision]
created: "2026-12-25"
updated: "2026-12-25"
related: [same_domain_rs256_sso.md]
authoring_mode: ai_generated
---

# 致远 OA 双票机制与防预检 SSO 架构

## 1. 背景与根因（Lessons）

1. **2026-12-18 晚 OA 升级导致「单票复用」变为「双票独立签发」**：
   - 阶段 1（`Jakarta Commons-HttpClient/3.1` 服务端握手）发送 `Ticket_A`，且超时极短（Nginx 日志中约 70% 记录为 `499`）；
   - 阶段 2（用户浏览器跳转）携带全新且独立有效的 `Ticket_B`（附带 `&interneturl=http://oa.izpje.com:80`）。
   - 若服务端禁止 `stage=login` 回源向 OA 验票、仅依赖阶段 1 缓存（如 2026-12-23 服务器上的未入库热改版本），会导致 `LOGIN_MISS` 100% 跳转 `/login-failed`。
2. **QQ浏览器云安全扫描器抢先消耗一次性票据**：
   - 腾讯上海云安全节点（`180.163.28.0/22`）会在用户点击后提前 0.5～7 秒对 `stage=login` 的 `GET` URL 发起纯 HTTP 预检（不执行 JS）。若 `GET` 直接核销 OA 一次性票据，真实用户会被抢票导致登录失败。
3. **禁止直接在线上绕过 Git 热改路由**：
   - 2026-12-23 曾在服务器 `/var/www/Omni/app/api/sso/seeyon/route.ts` 直接手工修改而未同步至 Git，后续排查与回溯需保持仓库为唯一事实源。

## 2. 架构决策（Decisions）

1. **采用「GET 轻量跳板页 + POST 核销签发」**：
   - `GET /api/sso/seeyon?stage=login&ticket=...` 不触碰、不消耗 OA 票据，仅返回零闪烁自动提交 HTML 表单（`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、严格 HTML 实体转义）。
   - `POST /api/sso/seeyon` 真正执行票据核销、签发 RS256 `token` 与 Host-Only `omni_oa_ticket` Cookie，并以 `303 See Other` 重定向至 `/`。
2. **单票与双票双模兼容 + 并发单飞 + 防重放墓碑**：
   - 核心逻辑抽离至 `lib/seeyon-sso.ts`（`SeeyonTicketCoordinator`）。
   - `consumeForLogin` 先查 `verifiedCache`（兼容旧单票），未命中时直接通过单飞锁向 OA `/seeyon/thirdpartyController.do` 核销 `Ticket_B`（适配新双票）。
   - 已核销票据写入 `consumedTombstones`（60s TTL），阻止重放并避免重复回源。
3. **安全细节**：
   - 重定向 Origin 固定取 `SEEYON_APP_ORIGIN` 或校验后的 `Host` 头，不信任外部可伪造的 `x-forwarded-host`；
   - 日志仅输出票据 SHA-256 前 12 位摘要 `ref`，严禁记录原始票据与正文。
