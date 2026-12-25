# 致远 OA 单点登录（SSO）技术说明与架构规范

- **归档日期**：2026-12-25
- **文档版本**：v2.1（生产基线）
- **阶段状态**：已完成，生产环境已部署并通过致远 OA 入口实测验证
- **涉及模块/文件**：
  - [lib/seeyon-sso.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/lib/seeyon-sso.ts)（票据校验、阶段判定、防预检跳板页、`SeeyonTicketCoordinator` 单飞协调器）
  - [app/api/sso/seeyon/route.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/app/api/sso/seeyon/route.ts)（`GET` 握手/跳板与 `POST` 核销签发入口）
  - [lib/jwt.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/lib/jwt.ts)（RS256 非对称签发/验签、JWKS 导出、Host-Only 票据隔离、安全域名解析）
  - [lib/sso.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/lib/sso.ts)（RBAC 权限判定、`aud` 白名单聚合、三枚 Cookie 读写与清理）
  - [app/api/sso/launch/route.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/app/api/sso/launch/route.ts)（同域子应用跳转与 `aud` 实时刷新网关）
  - [app/.well-known/jwks.json/route.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/app/.well-known/jwks.json/route.ts) 与 [app/api/sso/public-key/route.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/app/api/sso/public-key/route.ts)（公钥发布端点）
  - [app/api/auth/logout/route.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/app/api/auth/logout/route.ts)（单点登出 SLO）
  - [proxy.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/proxy.ts)（门户请求级 RS256 验签与上游请求头注入）
  - [app/login-failed/page.tsx](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/app/login-failed/page.tsx)（登录失败引导页）
  - [tests/seeyon-sso.test.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/tests/seeyon-sso.test.ts)、[tests/jwt.test.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/tests/jwt.test.ts)、[tests/sso.test.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/tests/sso.test.ts)（离线单元测试）
- **文档关系**：本文档全面替代早期 [002_seeyon_sso_integration.md](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/docs/002_seeyon_sso_integration.md) 中的旧版单票 + HS256 说明；同域子应用接入代码请配套查阅 [018_same_domain_rs256_sso_guide.md](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/docs/018_same_domain_rs256_sso_guide.md) 与 [child-app-middleware-template.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/docs/child-app-middleware-template.ts)。

---

## 1. 本阶段完成工作与版本演进 (What Was Done)

Omni 统一门户作为建安万维企业数字化工作台入口，承担「连接致远 OA 身份源」与「向 `*.izpje.com` 同域子系统安全透传用户身份」两项核心职责。自上线以来，致远 OA 单点登录链路共经历三次关键演进：

| 版本 | 日期 | 核心特征 | 演进动因 / 解决的问题 |
| :--- | :--- | :--- | :--- |
| **v1.0** | 2026-07 | CIP 门户认证两阶段握手 + 内存单票缓存 + `HS256` 共享密钥签发 JWT | 替代旧版“关联系统管理”（无法解析 `{ticket}`），首次打通致远 OA 免登 |
| **v2.0** | 2026-12-03 | `RS256` 非对称公私钥签发、JWKS/PEM 公钥发布、OA `ticket` 隔离至 Host-Only Cookie、应用级 `ssoEnabled` 与 `aud` 白名单网关 | 消除对称密钥横向伪造风险、隔离 OA 原始票据、实现门户后台应用级授权控制 |
| **v2.1（当前）** | 2026-12-25 | **单票/双票双模自适应** + **`GET` 轻量跳板页转 `POST` 核销（`303 See Other`）** + 并发单飞锁 + 60s 防重放墓碑 | 修复致远 OA 2026-12-18 升级导致的双票独立签发故障，彻底免疫浏览器云端安全扫描器 `GET` 预检抢票 |

---

## 2. 致远 OA 侧集成配置规范

- **OA 配置路径**：致远 OA 后台 → `CIP 集成平台` → `单点登录` → `门户认证机制`

| 配置项 | 生产配置值 | 用途说明 |
| :--- | :--- | :--- |
| **SSO 接口** | `https://omni.izpje.com/api/sso/seeyon?stage=handshake` | 阶段 1：OA 服务端主动发起票据握手校验 |
| **PC 登录地址** | `https://omni.izpje.com/api/sso/seeyon?stage=login` | 阶段 2：用户点击入口后浏览器重定向的目标地址 |

### 2.1 OA 升级后的请求行为特征

1. **票据格式**：同时传递 `ticket` 与别名 `v5ticket`，为 **64 位有符号长整型字符串**（可带负号 `-`，如示例 `"-5314822922476173687"`）。严禁转为 JS `Number` 处理，否则超出安全整数范围会丢失精度。
2. **双票独立签发**：2026-12-18 晚致远 OA 升级后，阶段 1（OA 服务端 `Jakarta Commons-HttpClient/3.1`）携带 `Ticket_A`，阶段 2（用户浏览器）携带全新独立生成的 `Ticket_B`（并附加 `&interneturl=http://oa.izpje.com:80`）。两张票据相互独立，`Ticket_B` 本身可直接向 OA 验票接口兑换 `LoginName`。
3. **阶段 1 短超时特征**：OA 服务端对 `stage=handshake` 超时阈值极短，Nginx 日志中常见阶段 1 记录为 `HTTP 499`（客户端提前断开），且阶段 2 浏览器请求可能与阶段 1 几乎同时到达。
4. **每日巡检特征**：致远 OA 服务端通常在每日凌晨 `03:01` 左右发送不带 `ticket` 的探测请求（`GET /api/sso/seeyon?stage=handshake`、`GET /api/sso/seeyon?stage=login`），属正常巡检行为。

---

## 3. 核心架构与实现细节 (Technical Decisions)

### 3.1 端到端认证与单点登出时序

```mermaid
sequenceDiagram
    actor User as "用户浏览器"
    participant Scanner as "云安全预检节点 (如QQ浏览器)"
    participant OA as "致远 OA (oa.izpje.com)"
    participant Route as "Omni /api/sso/seeyon"
    participant Coord as "SeeyonTicketCoordinator"
    participant App as "同域子系统 (*.izpje.com)"

    User->>OA: 点击门户导航入口
    par 阶段 1: 服务端握手 (可超时 499，不阻断登录)
        OA->>Route: "GET ?stage=handshake&ticket=Ticket_A"
        Route->>Coord: "handshake(Ticket_A)"
        Coord->>OA: "GET /seeyon/thirdpartyController.do?ticket=Ticket_A"
        OA-->>Coord: "响应头 LoginName: <账号>"
        Coord-->>Route: "写入 verifiedCache (60s)"
        Route-->>OA: "200 text/plain: SSOOK / SSOLogoutError"
    and 阶段 2A: 浏览器跳板 (零消耗防预检)
        opt 云安全网关提前预检
            Scanner->>Route: "GET ?stage=login&ticket=Ticket_B"
            Route-->>Scanner: "200 text/html (仅含表单，不执行JS不耗票)"
        end
        OA-->>User: "302 重定向到 ?stage=login&ticket=Ticket_B"
        User->>Route: "GET ?stage=login&ticket=Ticket_B"
        Route-->>User: "200 text/html 自动提交跳板页"
    end

    Note over User,Route: 阶段 2B: POST 真正核销票据与签发会话
    User->>Route: "POST /api/sso/seeyon (body: ticket=Ticket_B)"
    Route->>Coord: "consumeForLogin(Ticket_B)"
    alt 旧版单票复用 (命中 verifiedCache)
        Coord-->>Route: "原子删除缓存并写入墓碑，返回 loginName"
    else 新版双票独立签发 (缓存未命中)
        Coord->>OA: "单飞 GET /seeyon/thirdpartyController.do?ticket=Ticket_B"
        OA-->>Coord: "响应头 LoginName: <账号>"
        Coord-->>Route: "写入 60s 防重放墓碑，返回 loginName"
    end
    Route-->>User: "303 See Other -> / (Set-Cookie: token, session_active, omni_oa_ticket)"

    Note over User,App: 阶段 3: 同域子系统免登跳转
    User->>App: "经 /api/sso/launch?appId=... 刷新 aud 后 302 跳转"
    App->>Route: "读取 Cookie token + JWKS 公钥验签 RS256 & 校验 aud"

    Note over User,OA: 阶段 4: 单点登出 (SLO)
    User->>Route: "POST /api/auth/logout"
    Route->>OA: "异步 GET /seeyon/thirdparty.do?method=logoutNotify&ticket=Ticket_B"
```

### 3.2 分阶段协议契约详解

#### 阶段 1：服务端握手（`GET /api/sso/seeyon?stage=handshake`）
- **输入校验**：通过 `resolveSsoStage` 校验 `stage` 唯一且合法；通过 `parseSeeyonTicket` 校验 `ticket` 与 `v5ticket`（若同时存在必须一致，且禁止空白符、控制字符、`{ticket}`/`$$Ticket$$` 占位符、长度 `<= 1024`）。
- **回源验票**：调用 `${SEEYON_OA_HOST}/seeyon/thirdpartyController.do?ticket=<encoded>`（`cache: 'no-store'`、`redirect: 'manual'`、超时 `8s`）。
- **身份解析**：`extractLoginNameFromOaResponse` 优先读取响应头 `LoginName` / `loginname`；未命中时回退解析 JSON/XML 或纯文本账号，并统一经 `sanitizeLoginName` 过滤保留字（`SSOOK`、`SSOLogoutError`、`null`、`undefined`、`false`、`error`）与包含 `<` 或空白的异常正文。
- **响应契约**：成功返回 `200 text/plain` 字面量 `SSOOK`，失败返回 `200 text/plain` 字面量 `SSOLogoutError`（附带 `Cache-Control: private, no-store, no-cache, must-revalidate`、`Referrer-Policy: no-referrer`）。

#### 阶段 2A：浏览器反预检跳板（`GET /api/sso/seeyon?stage=login`）
- **零消耗原则**：该请求**不调用 OA 验票接口、不读写内存缓存**，因此任何不执行 JS 的安全网关/爬虫预检请求都不会作废一次性票据。
- **跳板页实现**：`buildLoginTrampolineHtml` 返回极简 HTML5 页面，内含 `<form id="sso-form" method="POST" action="/api/sso/seeyon">` 与自动提交脚本；同时对 `ticket` 和 `action` 做严格 HTML 实体转义防 XSS，提供 `<noscript>` 手动按钮降级，并设置响应头 `X-Frame-Options: DENY` 防点击劫持。
- **无票/非法兜底**：若缺失合法票据，显式 `stage=login` 直接 `302` 重定向至 `/login-failed`；未传 `stage` 的历史无参探测返回 `400 JSON`。

#### 阶段 2B：票据核销与会话签发（`POST /api/sso/seeyon`）
- **入参兼容**：同时支持 `application/x-www-form-urlencoded` 表单与 `application/json` 请求体读取 `ticket`。
- **协调器状态机（`SeeyonTicketCoordinator.consumeForLogin`）**：
  1. 清理已过期的缓存与墓碑条目；
  2. 开发环境（`NODE_ENV !== 'production'`）特例：`dev-zadmin` 直通 `'zadmin'`；
  3. **防重放检查**：若 `ticket` 位于 `consumedTombstones` 且未过期，立即拦截并返回 `null`（`LOGIN_REPLAY_BLOCKED`）；
  4. **单票缓存命中**：若 `verifiedCache` 命中未过期记录，原子移除缓存、写入 `consumedTombstones`（60s）并返回 `loginName`（`LOGIN_CACHE_HIT`）；
  5. **双票直接核销**：若未命中缓存，通过 `inFlight` 单飞锁向 OA 发起一次 `thirdpartyController.do` 核销；验票成功后再次检查防重放、写入 60s 墓碑并返回 `loginName`（`LOGIN_DIRECT_VERIFY_OK`）。
- **会话签发与跳转**：聚合用户姓名、部门、业务角色及已授权 SSO 应用列表（`buildSsoClaimsForUser`），写入三枚 Cookie，记录 `SystemLog`（`actionType: 'SSO_LOGIN'`），以 **`303 See Other`** 重定向至门户首页 `/`（失败则 `303` 重定向至 `/login-failed`）。

#### 阶段 3：门户路由鉴权、同域子应用免登与单点登出（SLO）
- **请求级鉴权（[proxy.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/proxy.ts)）**：拦截除静态资源、`.well-known`、`api/sso/seeyon`、`api/sso/public-key` 外的全部路径，以 RS256 公钥验签 `token`（`aud: 'omni'`），注入上游请求头 `x-user-id`（失效或未登录降级为 `'guest'`）。
- **子应用实时授权跳转（[app/api/sso/launch/route.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/app/api/sso/launch/route.ts)）**：直接读取并独立验签 `token` Cookie（不信任外部 `x-user-id` 头），实时校验用户对目标应用的 RBAC 权限、写入访问审计、重新签发带最新 `aud` 白名单的根域 `token` Cookie 后 `302` 跳转目标 URL（校验仅允许 `http:` / `https:` 协议）。
- **单点登出（[app/api/auth/logout/route.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/app/api/auth/logout/route.ts)）**：优先从 Host-Only `omni_oa_ticket` 校验并提取原始 OA `ticket`，清理全部 3 枚 Cookie，并在后台异步请求 `${SEEYON_OA_HOST}/seeyon/thirdparty.do?method=logoutNotify&ticket=<ticket>` 通知致远 OA 注销会话。

---

## 4. 凭据存储模型与安全边界

### 4.1 三枚 Cookie 设计对照表

| Cookie 名称 | Domain 作用域 | 关键属性 | 有效期 | 承载内容与作用 |
| :--- | :--- | :--- | :--- | :--- |
| **`token`** | 根域 `.izpje.com`（本地/IP 访问不设） | `HttpOnly`、`Secure`（生产）、`SameSite=Lax`、`Path=/` | 8 小时 | RS256 JWT，承载用户身份与授权应用 `aud` 白名单；供门户及开启 SSO 的同域子系统验签 |
| **`session_active`** | 根域 `.izpje.com`（本地/IP 访问不设） | 非 `HttpOnly`、`Secure`（生产）、`SameSite=Lax`、`Path=/` | 8 小时 | 固定值 `'true'`，仅作前端存活探针，辅助客户端超时自动触发登出 |
| **`omni_oa_ticket`** | **Host-Only（不设置 `Domain`）** | `HttpOnly`、`Secure`（生产）、`SameSite=Lax`、`Path=/` | 8 小时 | RS256 JWT（`aud: 'omni-slo'`），隔离保存致远 OA 原始 `ticket`，**兄弟子域完全无法读取** |

### 4.2 RS256 JWT Payload 与公钥端点

- **公钥发布端点**（均免登录访问，`Cache-Control: public, max-age=3600`）：
  - JWKS：`GET https://omni.izpje.com/.well-known/jwks.json`（含 RFC 7638 `kid`、`alg: 'RS256'`、`use: 'sig'`）
  - PEM：`GET https://omni.izpje.com/api/sso/public-key`（SPKI 公钥文本）
- **共享 `token` Claims 结构示例**（`omni_oa_ticket` 因 `aud: 'omni-slo'` 严格隔离，二者无法混用）：

```json
{
  "sub": "zhangsan",
  "loginName": "zhangsan",
  "name": "张三",
  "deptId": "dept-1001",
  "deptName": "数字化建设部",
  "roles": ["operator"],
  "iss": "omni",
  "aud": ["omni", "attendance"],
  "iat": 1798150000,
  "exp": 1798178800
}
```

### 4.3 关键安全加固项

1. **算法锁定与防降级**：[lib/jwt.ts](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/lib/jwt.ts) 验签强制指定 `algorithms: ['RS256']` 与 `issuer: 'omni'`，拒绝 `HS256` 降级攻击与篡改/过期令牌。
2. **防开放重定向与 Host 注入**：`resolveSafeAppOrigin` 优先读取 `SEEYON_APP_ORIGIN`，回退时仅使用经格式校验的 `Host` 头，忽略外部可伪造的 `x-forwarded-host`。
3. **防敏感信息泄露**：所有 `[seeyon]` 日志仅记录票据的 SHA-256 前 12 位摘要（`ref`），禁止记录完整 URL、原始 `ticket`、用户名或 OA 响应正文。
4. **防 CSRF/重放与并发击穿**：`consumedTombstones`（60s）阻止同一票据重复核销，`inFlight` 并发单飞锁防止同一张票并发请求 OA 两次导致误失效。

---

## 5. 踩坑经验与避坑指南 (Pitfalls & Gotchas)

- **遇到问题 1：OA 升级后双票独立签发 + 阶段 1 `HTTP 499` 超时**
  - **现象**：2026-12-18 晚 OA 升级后，先出现浏览器白屏返回 `SSOOK`（需手动刷新一次才能登录），后在 12-23 手工热改后变成 100% 跳转 `/login-failed`。
  - **原因**：升级后 OA 阶段 1 发送 `Ticket_A`（常因极短超时被 OA 断开报 `499`），阶段 2 浏览器携带全新的 `Ticket_B`；旧版仅靠单票缓存判断阶段，而 12-23 热改版本又禁止了 `stage=login` 回源 OA 验票。
  - **避坑提示**：**切勿删除** `SeeyonTicketCoordinator.consumeForLogin` 中“缓存未命中时直接向 OA 回源验票”的逻辑分支。

- **遇到问题 2：QQ 浏览器云安全扫描器抢先消耗一次性票据**
  - **现象**：Nginx 日志显示部分员工点击门户时，腾讯上海云安全节点（`180.163.28.0/22`）比真实浏览器提前 `0.5～7 秒` 请求带票据的 `stage=login` URL。
  - **解决方案**：改用 **`GET` 返回轻量跳板页 → JS 自动 `POST` 真正核销票据**，纯 HTTP `GET` 预检不执行 JS，完全不会消耗 OA 票据。
  - **避坑提示**：**切勿**将 `consumeForLogin` 核销逻辑移回 `GET` Handler 中执行。

- **遇到问题 3：`POST` 重定向状态码误用导致页面异常**
  - **解决方案**：`POST /api/sso/seeyon` 完成后必须使用 **`303 See Other`** 跳转至 `/` 或 `/login-failed`。
  - **避坑提示**：**切勿**改用 `307 Temporary Redirect`，否则浏览器会对 `/` 或 `/login-failed` 重复发起 `POST` 请求导致 `405 Method Not Allowed`。

- **遇到问题 4：`proxy.ts` matcher 过宽与线上绕过 Git 热改**
  - **现象**：曾因 `proxy.ts` 排除了整个 `api/sso` 前缀导致 `/api/sso/launch` 身份丢失报 `403`；2026-12-23 也曾发生直接在服务器手工修改 `route.ts` 而未入 Git 造成排障口径偏差。
  - **避坑提示**：`proxy.ts` 只能精确排除 `api/sso/seeyon` 与 `api/sso/public-key`（必须放行 `api/sso/launch`）；任何线上热修都必须以 Git 仓库为唯一事实源提交并归档。

---

## 6. 运维配置、排障手册与后续交接指引 (Handover Notes)

### 6.1 环境变量配置清单（脱敏模板）

| 变量名 | 是否必填 | 说明 |
| :--- | :---: | :--- |
| `JWT_PRIVATE_KEY` | 必填 | RSA-2048 PKCS#8 私钥（由 `pnpm exec tsx scripts/generate_jwt_keys.ts` 在服务器独立生成，支持 `\n` 转义或 Base64） |
| `JWT_PUBLIC_KEY` | 必填 | 与私钥配对的 SPKI 公钥 |
| `SEEYON_OA_HOST` | 选填 | 致远 OA 地址，默认 `https://oa.izpje.com` |
| `SEEYON_APP_ORIGIN` | 选填 | 门户固定外部 Origin，如 `https://omni.izpje.com` |
| `COOKIE_DOMAIN` | 选填 | 根域 Cookie 作用域，默认 `.izpje.com` |
| `SHARED_JWT_SECRET` | 已废弃 | 旧版 HS256 密钥，当前版本已不再读取 |

### 6.2 `[seeyon]` 日志事件码速查表

| 事件码 | 含义 | 是否正常 | 排查方向 |
| :--- | :--- | :---: | :--- |
| `HANDSHAKE_OK` | 阶段 1 握手向 OA 验票成功并缓存 | 正常 | — |
| `HANDSHAKE_REPEAT` | 阶段 1 重复收到同一有效票据，幂等返回 `SSOOK` | 正常 | — |
| `LOGIN_TRAMPOLINE` | 阶段 2A `GET` 已下发自动提交 `POST` 跳板页 | 正常 | 若只有此日志无后续 `POST`，检查用户浏览器脚本拦截或云安全预检 |
| `LOGIN_CACHE_HIT` | 阶段 2B 命中单票缓存完成核销 | 正常 | — |
| `LOGIN_DIRECT_VERIFY_OK` | 阶段 2B 双票模式直接向 OA 核销 `Ticket_B` 成功 | 正常 | — |
| `LOGIN_OK` | RS256 Cookie 签发完成并 `303` 跳转 `/` | 正常 | — |
| `LOGIN_REPLAY_BLOCKED` | 同一票据在 60s 内重复提交 `POST` 被墓碑拦截 | 防护生效 | 若普通用户频繁出现，检查前端是否重复提交 |
| `OA_NO_LOGIN_NAME` | OA 接口返回 `200` 但无合法 `LoginName` | 异常 | 检查票据是否已被外部消耗或过期 |
| `OA_HTTP_ERROR` / `OA_REQUEST_FAILED` | 回源 OA 接口返回非 `200` 或网络/超时异常 | 异常 | 检查服务器到 `oa.izpje.com` 连通性及 OA 服务状态 |
| `LOGIN_FINALIZE_FAILED` | 签发 JWT、写入 Cookie 或记录审计日志异常 | 异常 | 检查 `.env` 中 `JWT_PRIVATE_KEY` / `JWT_PUBLIC_KEY` 及 MySQL 状态 |

### 6.3 常用验证与部署命令

```bash
# 本地 / 远程离线单元测试（15/15）
pnpm exec tsx --test tests/jwt.test.ts tests/sso.test.ts tests/seeyon-sso.test.ts

# 类型检查与生产构建
pnpm exec tsc --noEmit
pnpm build

# 线上关键端点健康探测
curl -sS -o /dev/null -w "HOME HTTP %{http_code}\n" https://omni.izpje.com/
curl -sS -o /dev/null -w "JWKS HTTP %{http_code}\n" https://omni.izpje.com/.well-known/jwks.json
curl -sS -w "\nHTTP %{http_code}\n" "https://omni.izpje.com/api/sso/seeyon?stage=handshake"
curl -sS -o /dev/null -D - -X POST -d "ticket=invalid_probe_ticket" "https://omni.izpje.com/api/sso/seeyon" | grep -iE "^(HTTP/|location:)"
```

### 6.4 后续交接与演进事项

- [x] 已适配致远 OA 2026-12-18 升级后的双票独立签发机制并防云安全预检抢票。
- [x] 已完成 RS256 非对称公钥升级、OA 票据 Host-Only 隔离与 `/api/sso/launch` 权限加固。
- [ ] **扩容约束（重要）**：当前 `SeeyonTicketCoordinator`（`verifiedCache`、`consumedTombstones`、`inFlight`）基于 Node.js 单进程内存，PM2 的 `Omni` 实例必须保持 **单进程 `fork` 模式**；若未来扩展为多实例 `cluster` 或多容器副本，需将票据协调状态迁移至 Redis 共享存储。
- [ ] **日志观察**：持续关注 `[seeyon]` 日志中 `OA_REQUEST_FAILED` 与 `OA_NO_LOGIN_NAME` 比例，必要时与 OA 厂商确认 `thirdpartyController.do` 的超时与票据 TTL 策略。
- [ ] **子应用全量接入**：参考 [018_same_domain_rs256_sso_guide.md](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/docs/018_same_domain_rs256_sso_guide.md) 推进其余 `*.izpje.com` 同域子系统接入 JWKS 公钥验签。
- **关联文档**：
  - [cairn/seeyon_sso_dual_ticket_and_antiprefetch.md](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/cairn/seeyon_sso_dual_ticket_and_antiprefetch.md)
  - [cairn/same_domain_rs256_sso.md](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/cairn/same_domain_rs256_sso.md)
  - [docs/018_same_domain_rs256_sso_guide.md](file:///c:/Users/gaoft/Documents/CodeSpace/Omni/docs/018_same_domain_rs256_sso_guide.md)
