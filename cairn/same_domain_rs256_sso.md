---
type: project_topic
status: active
summary: "同域 RS256 非对称 SSO 凭据传递、OA Ticket Host-Only 隔离与应用级 SSO 开关架构"
tags: [sso, rs256, jwks, cookie, security, rbac]
contains: [knowledge, decision]
created: "2026-12-03"
updated: "2026-12-03"
related: [rbac_decoupling_and_master_detail_center.md]
authoring_mode: ai_generated
---

# 同域 RS256 非对称 SSO 与应用级 Cookie 授权架构

## 1. 架构决策

1. **RS256 替代 HS256**：
   - 由门户私钥（`JWT_PRIVATE_KEY`）统一签发 `RS256` JWT，不再与子系统共享对称密钥 `SHARED_JWT_SECRET`。
   - 门户提供 `/.well-known/jwks.json` 与 `/api/sso/public-key` 供所有子应用只读验签，杜绝单个子系统密钥泄露导致全局身份伪造。
2. **OA Ticket Host-Only 隔离**：
   - 将致远 OA 原始 `ticket` 放入不指定 `Domain` 的 HttpOnly Cookie `omni_oa_ticket`（`aud: 'omni-slo'`），仅 `omni.izpje.com` 可见，用于 `/api/auth/logout` 通知 OA 登出；共享给子域的 `token` Cookie 不再包含 OA `ticket`。
3. **应用级 `ssoEnabled` 开关 + `aud` 白名单**：
   - `App.ssoEnabled` 默认 `false`（最小授权原则）。
   - 用户从门户点击已开启 SSO 的应用时走 `/api/sso/launch?appId=...`，服务端实时校验 RBAC 权限、刷新根域 `token` Cookie（`aud` 写入 `['omni', ...authorizedSsoAppKeys]`）并 302 跳转。
   - 子应用验签强制校验 `iss: 'omni'` 与 `aud: <OMNI_APP_KEY>`。

## 2. 关键文件索引

- 密钥与 JWT 核心：`lib/jwt.ts`
- SSO 声明聚合与 Cookie 读写：`lib/sso.ts`
- 公钥发布端点：`app/.well-known/jwks.json/route.ts`、`app/api/sso/public-key/route.ts`
- 跳转实时刷新网关：`app/api/sso/launch/route.ts`
- 登录/登出/Proxy：`app/api/sso/seeyon/route.ts`、`app/api/auth/logout/route.ts`、`proxy.ts`
- 子应用模板与接入指南：`docs/child-app-middleware-template.ts`、`docs/018_same_domain_rs256_sso_guide.md`
